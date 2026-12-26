import { describe, expect, test } from 'bun:test';
import {
  answersTo,
  callingCode,
  compareNames,
  nameOf,
  parsePhone,
  phoneOfDigits,
} from '#packages/core/src/people-names.ts';

const compare = (a: string, b: string) => compareNames(nameOf(a), nameOf(b));

describe('numbers', () => {
  test('a number with its country is one key however it is written', () => {
    for (const text of ['+49 170 1234567', '0049 170 1234567', '+49 (0) 170-123 4567', '+49.170.1234567 ext 12']) {
      expect([text, parsePhone(text)]).toEqual([text, { e164: '+491701234567', assumed: false }]);
    }
  });

  test('a number with no country is no number, unless the owner has one to assume', () => {
    expect(parsePhone('0170 1234567')).toBeNull();
    expect(parsePhone('170 1234567')).toBeNull();
    expect(parsePhone('0170 1234567', '49')).toEqual({ e164: '+491701234567', assumed: true });
    expect(parsePhone('(555) 123-4567', '1')).toEqual({ e164: '+15551234567', assumed: true });
    expect(parsePhone('0555 123 4567', '7')).toBeNull();
  });

  test('what is not a number is not one', () => {
    for (const text of ['', 'call me', '+1', '+999 123 4567', '12345', '+49 170']) {
      expect([text, parsePhone(text, '49')]).toEqual([text, null]);
    }
  });

  test('calling codes are found by their length', () => {
    expect(['1', '7', '20', '49', '971', '966', '353'].map((c) => callingCode(`${c}5551234567`))).toEqual([
      '1',
      '7',
      '20',
      '49',
      '971',
      '966',
      '353',
    ]);
    expect(callingCode('999123456')).toBe('');
  });

  test('a WhatsApp number is its digits', () => {
    expect(phoneOfDigits('491701234567')).toEqual({ e164: '+491701234567', assumed: false });
    expect(phoneOfDigits('1234')).toBeNull();
    expect(phoneOfDigits('12a45678')).toBeNull();
  });
});

describe('names', () => {
  test('case, diacritics, punctuation and spacing do not count', () => {
    expect(compare('Zoë  Müller', 'zoe muller')).toBe('equal');
    expect(compare("Dara O'Neil", 'DARA  ONEIL')).toBe('equal');
    expect(compare('Jean-Luc Picard', 'jean luc picard')).toBe('equal');
    expect(compare('Sam 😀 Rivers', 'Sam Rivers')).toBe('equal');
  });

  test('the common spellings of an Arabic name are one name', () => {
    for (const variant of ['Mohammed', 'Muhammad', 'Mohamed', 'Mohammad', 'Mohamad', 'محمد']) {
      expect([variant, compare(`${variant} Khalil`, 'Muhammad Khalil')]).toEqual([variant, 'equal']);
    }
    for (const variant of ['Yusuf', 'Youssef', 'Yousef', 'يوسف']) {
      expect([variant, compare(`${variant} Nader`, 'Yousuf Nader')]).toEqual([variant, 'equal']);
    }
    for (const variant of ['Khalid', 'Khaled', 'خالد']) {
      expect([variant, compare(`${variant} Rahal`, 'Khalid Rahal')]).toEqual([variant, 'equal']);
    }
  });

  test('Arabic and Latin spellings of a full name are one name', () => {
    expect(compare('محمد خليل', 'Mohammed Khalil')).toBe('equal');
    expect(compare('ادريس حداد', 'Idris Haddad')).toBe('equal');
    expect(compare('أحمد الرحال', 'Ahmed Al-Rahal')).toBe('equal');
    expect(compare('أحمد الرحال', 'Ahmed Alrahal')).toBe('equal');
    expect(compare('أحمد رحال', 'Ahmed Alrahal')).toBe('none'); // no al- beside it: a name of its own
    expect(compare('ليلى منصور', 'Laila Mansour')).toBe('equal');
    expect(compare('سارة عادل', 'Sarah Adel')).toBe('equal');
  });

  test('an unknown Arabic name is matched by its consonants across the scripts', () => {
    expect(compare('نادر شكري', 'Nader Shukri')).toBe('equal');
    expect(compare('نادر شكري', 'Nader Shakeri')).toBe('equal');
    expect(compare('نادر شكري', 'Nader Sheikh')).toBe('none');
  });

  test('al- and el- prefixes, joined or apart, do not count', () => {
    expect(compare('Ahmed El-Sayed', 'Ahmad Sayed')).toBe('equal');
    expect(compare('Idris Al Haddad', 'Idris Haddad')).toBe('equal');
    expect(compare('rami al-hijazi', 'رامي الحجازي')).toBe('equal');
    expect(compare('Nader Al-Shukri', 'نادر الشكري')).toBe('equal');
    expect(compare('Ahmed Alsayed', 'Ahmad Sayed')).toBe('equal');
    expect(compare('Idris Alnajjar', 'Idris Al-Najjar')).toBe('equal');
    expect(compare('Idris Elnajjar', 'Idris El Najjar')).toBe('equal');
    expect(compare('Albert Rahal', 'Bert Rahal')).toBe('none');
  });

  test('Abd names are one name however they are joined', () => {
    expect(compare('Abdulrahman Rahal', 'Abd al-Rahman Rahal')).toBe('equal');
    expect(compare('Abdel Rahman Rahal', 'عبد الرحمن Rahal')).toBe('equal');
    expect(compare('عبدالرحمن رحال', 'Abdelrahman Rahal')).toBe('equal');
    expect(compare('Abdullah Rahal', 'عبدالله رحال')).toBe('equal');
    expect(compare('Abdullah Rahal', 'Abdulrahman Rahal')).toBe('none');
  });

  test('different people with similar names are not the same name', () => {
    expect(compare('Idris Haddad', 'Amir Haddad')).toBe('none');
    expect(compare('Idris Haddad', 'Idris Khalil')).toBe('none');
    expect(compare('Rami Hijazi', 'Rami Haddad')).toBe('none');
    expect(compare('رامي حجازي', 'Rami Haddad')).toBe('none');
    expect(compare('Ali Haddad', 'Ola Haddad')).toBe('none');
    expect(compare('Salah Rahal', 'Saleh Rahal')).toBe('none');
    expect(compare('Hasan Rahal', 'Hussein Rahal')).toBe('none');
    expect(compare('Sam Rivers', 'Sam Rivera')).toBe('none');
  });

  test('a name that is only part of another is partial, never equal', () => {
    expect(compare('Idris', 'Idris Haddad')).toBe('partial');
    expect(compare('Idris Haddad', 'Idris Ali Haddad')).toBe('partial');
    expect(compare('Haddad', 'Idris Haddad')).toBe('partial');
    expect(compare('ادريس', 'Idris Haddad')).toBe('partial');
    expect(compare('Idris', 'Idris')).toBe('partial');
    expect(compare('Idris', 'Driss')).toBe('partial');
    expect(compare('Idris', 'Amir Haddad')).toBe('none');
  });

  test('an initial stands for a word', () => {
    expect(compare('M. Khalil', 'Mohammed Khalil')).toBe('partial');
    expect(compare('Idris H.', 'Idris Haddad')).toBe('partial');
    expect(compare('J. Khalil', 'Mohammed Khalil')).toBe('none');
  });

  test('a person answers to a name when they have every word of it', () => {
    const answers = (asked: string, listed: string) => answersTo(nameOf(asked), nameOf(listed));
    for (const [asked, listed] of [
      ['Idris', 'Idris Haddad'],
      ['Idris Haddad', 'Idris Ali Haddad'],
      ['Idris Haddad', 'Idris H.'],
      ['M. Khalil', 'Mohammed Khalil'],
    ] as const)
      expect([asked, listed, answers(asked, listed)]).toEqual([asked, listed, true]);
    for (const [asked, listed] of [
      ['Idris Haddad', 'Idris'],
      ['Idris Haddad', 'O'],
      ['Idris Haddad', 'Idris H Khalil'],
      ['Idris', 'O'],
      ['O', 'Idris'],
      ['', 'Idris'],
    ] as const)
      expect([asked, listed, answers(asked, listed)]).toEqual([asked, listed, false]);
  });

  test('an empty name matches nothing', () => {
    expect(compare('', 'Idris Haddad')).toBe('none');
    expect(compare('   ', '😀')).toBe('none');
  });
});
