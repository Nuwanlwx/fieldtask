import { allowedTargets } from './status-transitions';
import { TaskStatus } from './task.models';

type Row = [string, TaskStatus, string | null, boolean, boolean, TaskStatus[]];

describe('allowedTargets', () => {
  const rows: Row[] = [
    // [label, current, role, isMine, hasTechnician, expected]
    ['manager Open', 'Open', 'Manager', false, true, ['Open', 'Assigned', 'Done']],
    ['manager Assigned', 'Assigned', 'Manager', false, true, ['Open', 'Assigned', 'Done']],
    ['manager Done', 'Done', 'Manager', false, true, ['Open', 'Assigned', 'Done']],
    ['manager Open, no technician', 'Open', 'Manager', false, false, ['Open', 'Done']],
    ['manager Done, no technician', 'Done', 'Manager', false, false, ['Open', 'Done']],
    ['technician own Assigned', 'Assigned', 'Technician', true, true, ['Assigned', 'Done']],
    ['technician own Done', 'Done', 'Technician', true, true, ['Assigned', 'Done']],
    ['technician own Open', 'Open', 'Technician', true, true, []],
    ['technician not mine Assigned', 'Assigned', 'Technician', false, true, []],
    ['technician not mine Done', 'Done', 'Technician', false, true, []],
    ['technician not mine Open', 'Open', 'Technician', false, false, []],
    ['no role', 'Assigned', null, true, true, []],
    ['unknown role', 'Assigned', 'Guest', true, true, []],
  ];

  it.each(rows)('%s', (_label, current, role, isMine, hasTechnician, expected) => {
    expect(allowedTargets(current, role, isMine, hasTechnician)).toEqual(expected);
  });

  it('defaults hasTechnician to true', () => {
    expect(allowedTargets('Open', 'Manager', false)).toContain('Assigned');
  });
});
