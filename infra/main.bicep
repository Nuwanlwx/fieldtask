@description('Git commit SHA used as the image tag, matching the CI/CD pipeline convention (.github/workflows/ci-cd.yml).')
param imageTag string

@secure()
@description('Full connection string to the Azure SQL database. Supplied at deploy time, never defaulted or committed.')
param sqlConnectionString string

@secure()
@description('JWT signing key. Supplied at deploy time, never defaulted or committed.')
param jwtSigningKey string
@secure()
@description('Admin login password for the Azure SQL Server. Must match the real current password - this does not change it, only confirms it - or applying this template for real would attempt to reset it.')
param sqlAdminPassword string

@description('Azure region for most resources (the SQL server is the one exception, already in centralus).')
param location string = resourceGroup().location

@description('Base name used to derive resource names, matching what already exists.')
param baseName string = 'fieldtask'

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'workspace-${baseName}rgQNdz'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
  }
}
resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: '${baseName}acrdk'
  location: location
  sku: {
    name: 'Basic'
  }
  properties: {
    adminUserEnabled: true
  }
}
resource containerAppsEnv 'Microsoft.App/managedEnvironments@2023-05-01' = {
  name: '${baseName}-env'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}
resource apiApp 'Microsoft.App/containerApps@2023-05-01' = {
  name: '${baseName}-api'
  location: location
  properties: {
    environmentId: containerAppsEnv.id
    configuration: {
      ingress: {
        external: true
        targetPort: 8080
      }
      registries: [
        {
          server: acr.properties.loginServer
          username: acr.listCredentials().username
          passwordSecretRef: 'acr-password'
        }
      ]
      secrets: [
        { name: 'acr-password', value: acr.listCredentials().passwords[0].value }
        { name: 'connstr', value: sqlConnectionString }
        { name: 'jwtkey', value: jwtSigningKey }
      ]
    }
    template: {
      containers: [
        {
          name: 'fieldtask-api'
          image: '${acr.properties.loginServer}/fieldtask-api:${imageTag}'
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: [
            { name: 'ConnectionStrings__Default', secretRef: 'connstr' }
            { name: 'Jwt__SigningKey', secretRef: 'jwtkey' }
            { name: 'Cors__AllowedOrigins__0', value: 'https://${baseName}-web.${containerAppsEnv.properties.defaultDomain}' }
          ]
        }
      ]
      scale: {
        minReplicas: 0
        maxReplicas: 1
      }
    }
  }
}
resource webApp 'Microsoft.App/containerApps@2023-05-01' = {
  name: '${baseName}-web'
  location: location
  properties: {
    environmentId: containerAppsEnv.id
    configuration: {
      ingress: {
        external: true
        targetPort: 80
      }
      registries: [
        {
          server: acr.properties.loginServer
          username: acr.listCredentials().username
          passwordSecretRef: 'acr-password'
        }
      ]
      secrets: [
        { name: 'acr-password', value: acr.listCredentials().passwords[0].value }
      ]
    }
    template: {
      containers: [
        {
          name: 'fieldtask-web'
          image: '${acr.properties.loginServer}/fieldtask-web:${imageTag}'
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
        }
      ]
    }
  }
}


resource sqlServer 'Microsoft.Sql/servers@2023-05-01-preview' = {
  name: '${baseName}-sql-dk03'
  location: 'centralus'
  properties: {
    administratorLogin: 'fieldtaskadmin'
    administratorLoginPassword: sqlAdminPassword
    version: '12.0'
    publicNetworkAccess: 'Enabled'
  }
}

resource sqlDatabase 'Microsoft.Sql/servers/databases@2023-05-01-preview' = {
  parent: sqlServer
  name: 'fieldtaskdb'
  location: 'centralus'
  sku: {
    name: 'GP_S_Gen5_2'
    tier: 'GeneralPurpose'
  }
  properties: {
    maxSizeBytes: 34359738368
    minCapacity: json('0.5')
    autoPauseDelay: 60
  }
}
