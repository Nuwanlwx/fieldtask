export const environment = {
  apiBaseUrl: 'https://fieldtask-api.livelystone-92484eb8.eastus.azurecontainerapps.io/api/v1',
  // Gate 1 decision 9: off in production until the manual checks pass.
  offline: { enabled: false, staleDbPurgeDays: 7 },
};
