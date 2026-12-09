// sensitiveInput：切字後完整比對，敏感與不敏感各至少十多例
import { describe, expect, it } from 'vitest';
import { isSensitiveField, splitWords } from '../src/core/sensitiveInput.ts';
import type { SensitiveFieldMeta } from '../src/core/sensitiveInput.ts';

describe('isSensitiveField：敏感', () => {
  const cases: [string, SensitiveFieldMeta][] = [
    ['name=user_password', { name: 'user_password' }],
    ['name=apiKey', { name: 'apiKey' }],
    ['id=otp-code', { id: 'otp-code' }],
    ['name=cardNumber', { name: 'cardNumber' }],
    ['type=password', { type: 'password', name: 'login' }],
    ['type=PASSWORD 大寫', { type: 'PASSWORD' }],
    ['autocomplete=current-password', { autocomplete: 'current-password' }],
    ['autocomplete=new-password', { autocomplete: 'new-password' }],
    ['autocomplete=one-time-code', { autocomplete: 'one-time-code' }],
    ['autocomplete=cc-number', { autocomplete: 'cc-number' }],
    ['autocomplete=cc-csc 多 token', { autocomplete: 'section-pay billing cc-csc' }],
    ['name=passwd', { name: 'passwd' }],
    ['name=user-pwd', { name: 'user-pwd' }],
    ['ariaLabel=Enter your PIN', { ariaLabel: 'Enter your PIN' }],
    ['name=cvv', { name: 'cvv' }],
    ['id=card_cvc', { id: 'card_cvc' }],
    ['name=accessToken', { name: 'accessToken' }],
    ['name=client_secret', { name: 'client_secret' }],
    ['name=apikey 單字', { name: 'apikey' }],
    ['placeholder=API key 兩字', { placeholder: 'Your API key' }],
    ['name=APIKey 連續大寫', { name: 'APIKey' }],
    ['id=ssn', { id: 'ssn' }],
    ['name=bankIban', { name: 'bankIban' }],
    ['name=password2 字母數字交界', { name: 'password2' }],
    ['name=user[password] 括號', { name: 'user[password]' }],
  ];

  it.each(cases)('%s', (_label, meta) => {
    expect(isSensitiveField(meta)).toBe(true);
  });
});

describe('isSensitiveField：不敏感', () => {
  const cases: [string, SensitiveFieldMeta][] = [
    ['name=keyboard', { name: 'keyboard' }],
    ['name=monkey', { name: 'monkey' }],
    ['name=pinterest', { name: 'pinterest' }],
    ['id=spinner', { id: 'spinner' }],
    ['name=keynote', { name: 'keynote' }],
    ['name=username', { name: 'username' }],
    ['type=email', { type: 'email', name: 'email' }],
    ['placeholder=Search', { placeholder: 'Search products' }],
    ['name=cardigan', { name: 'cardigan' }],
    ['name=tokenizer', { name: 'tokenizer' }],
    ['name=secretary', { name: 'secretary' }],
    ['name=turnkey', { name: 'turnkey' }],
    ['autocomplete=username', { autocomplete: 'username' }],
    ['autocomplete=email', { autocomplete: 'email' }],
    ['空 meta', {}],
    ['null 欄位', { name: null, id: null, type: null }],
    ['name=api_version（只有 api 不算）', { name: 'api_version' }],
    ['name=shopping', { name: 'shopping' }],
  ];

  it.each(cases)('%s', (_label, meta) => {
    expect(isSensitiveField(meta)).toBe(false);
  });
});

describe('splitWords', () => {
  it('切 camelCase、底線、連字號、空白', () => {
    expect(splitWords('userPassword_field-name x')).toEqual([
      'user',
      'password',
      'field',
      'name',
      'x',
    ]);
    expect(splitWords('APIKey')).toEqual(['api', 'key']);
    expect(splitWords('otp2fa')).toEqual(['otp', '2', 'fa']);
  });
});
