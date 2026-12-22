import { describe, expect, it } from 'vitest';

import {
  normalizeRegistrationNumber,
  registrationNumberDeptSegment,
  STUDENT_REGISTRATION_PATTERN,
} from '../../src/modules/users/registration.js';

describe('registration number helpers', () => {
  it('accepts valid FAC/YY/DEPT/NNNNN patterns', () => {
    expect(STUDENT_REGISTRATION_PATTERN.test('CST/22/SWE/00825')).toBe(true);
    expect(STUDENT_REGISTRATION_PATTERN.test('EN/24/EE/12345')).toBe(true);
    expect(STUDENT_REGISTRATION_PATTERN.test('SCIT/21/CSAI/99999')).toBe(true);
  });

  it('rejects malformed registration numbers', () => {
    expect(STUDENT_REGISTRATION_PATTERN.test('cst/22/swe/00825')).toBe(false);
    expect(STUDENT_REGISTRATION_PATTERN.test('CST/2022/SWE/00825')).toBe(false);
    expect(STUDENT_REGISTRATION_PATTERN.test('CST/22/SWE/0825')).toBe(false);
    expect(STUDENT_REGISTRATION_PATTERN.test('CST/22/S/00825')).toBe(false);
    expect(STUDENT_REGISTRATION_PATTERN.test('C/22/SWE/00825')).toBe(false);
    expect(STUDENT_REGISTRATION_PATTERN.test('CST-22-SWE-00825')).toBe(false);
  });

  it('normalizes whitespace and casing', () => {
    expect(normalizeRegistrationNumber('  cst/22/swe/00825  ')).toBe('CST/22/SWE/00825');
  });

  it('extracts the DEPT segment only for valid numbers', () => {
    expect(registrationNumberDeptSegment('CST/22/SWE/00825')).toBe('SWE');
    expect(registrationNumberDeptSegment('EN/24/EE/12345')).toBe('EE');
    expect(registrationNumberDeptSegment('INVALID')).toBeNull();
    expect(registrationNumberDeptSegment('cst/22/swe/00825')).toBeNull();
  });
});
