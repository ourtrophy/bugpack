// core/networkFailure：GraphQL／tRPC 200 錯誤、HTTP 失敗、中止與網路錯誤的判定（陷阱 8）
import { describe, expect, it } from 'vitest';
import {
  BUSINESS_CODE_CHARS,
  BUSINESS_MESSAGE_CHARS,
  classify,
  detectBusinessError,
  isJsonContentType,
  type BusinessErrorInput,
  type ClassifyInput,
} from '../src/core/networkFailure.ts';

const JSON_CT = 'application/json; charset=utf-8';

function ok(bodyText: string, extra: Partial<ClassifyInput> = {}): ClassifyInput {
  return { status: 200, contentType: JSON_CT, bodyText, ...extra };
}

const trpcPlain = {
  error: { message: 'bad', code: -32600, data: { code: 'BAD_REQUEST', httpStatus: 400 } },
};
const trpcSuperjson = {
  error: { json: { message: 'bad', code: -32600, data: { code: 'BAD_REQUEST' } } },
};

describe('classify：GraphQL', () => {
  it.each<[string, ClassifyInput, ReturnType<typeof classify>]>([
    ['errors 非空', ok('{"errors":[{"message":"x"}]}'), 'graphql'],
    ['data 在前、errors 在後', ok('{"data":{"user":null},"errors":[{"message":"x"}]}'), 'graphql'],
    ['errors: [] 不算', ok('{"data":{"a":1},"errors":[]}'), null],
    ['errors 不是陣列不算', ok('{"errors":"oops"}'), null],
    ['只有 data 不算', ok('{"data":{"a":1}}'), null],
    ['批次陣列中任一元素有 errors', ok('[{"data":{}},{"errors":[{"message":"x"}]}]'), 'graphql'],
    ['批次陣列全部成功不算', ok('[{"data":{}},{"data":{}}]'), null],
    [
      'application/graphql-response+json',
      ok('{"errors":[{"message":"x"}]}', { contentType: 'application/graphql-response+json' }),
      'graphql',
    ],
    [
      'Content-Type 大小寫與參數不影響',
      ok('{"errors":[{"message":"x"}]}', { contentType: 'Application/JSON ; charset=UTF-8' }),
      'graphql',
    ],
    [
      '截斷前綴 { "errors" : [ {（含空白）判為失敗',
      ok('  { "errors" : [ { "message": "boom", "path": ["a', { truncated: true }),
      'graphql',
    ],
    [
      '截斷前綴無空白也判為失敗',
      ok('{"errors":[{"message":"boo', { truncated: true }),
      'graphql',
    ],
    ['截斷但開頭不是 errors 不算', ok('{"data":{"list":[1,2,', { truncated: true }), null],
    ['未標截斷的壞 JSON 不算', ok('{ "errors" : [ { "message"'), null],
    ['text/plain 的 200 不算', ok('{"errors":[{"message":"x"}]}', { contentType: 'text/plain' }), null],
    ['非 JSON 的 200 不算', ok('<html>errors</html>', { contentType: 'text/html' }), null],
    ['JSON 類型但內容不是 JSON 不算', ok('not json at all'), null],
    ['空 body 不算', ok(''), null],
  ])('%s', (_name, input, expected) => {
    expect(classify(input)).toBe(expected);
  });
});

describe('classify：tRPC', () => {
  it.each<[string, ClassifyInput, ReturnType<typeof classify>]>([
    ['v10 無 superjson', ok(JSON.stringify(trpcPlain)), 'trpc'],
    ['v10 有 superjson（error.json）', ok(JSON.stringify(trpcSuperjson)), 'trpc'],
    ['只有 data.code 字串', ok('{"error":{"message":"x","data":{"code":"NOT_FOUND"}}}'), 'trpc'],
    ['superjson 只有 json.data.code', ok('{"error":{"json":{"data":{"code":"UNAUTHORIZED"}}}}'), 'trpc'],
    ['批次陣列任一元素', ok(JSON.stringify([{ result: { data: 1 } }, trpcPlain])), 'trpc'],
    ['{"error": null} 不算', ok('{"error":null,"result":{"data":1}}'), null],
    ['{"error": ""} 不算', ok('{"error":""}'), null],
    ['error 是字串訊息不算', ok('{"error":"Something failed"}'), null],
    ['error 是陣列不算', ok('{"error":[{"code":1}]}'), null],
    ['error 物件沒有 code 不算', ok('{"error":{"message":"x"}}'), null],
    ['code 是字串不算（必須是數字）', ok('{"error":{"code":"-32600"}}'), null],
    ['data.code 是數字不算（必須是字串）', ok('{"error":{"data":{"code":400}}}'), null],
    ['正常 result 不算', ok('{"result":{"data":{"id":1}}}'), null],
  ])('%s', (_name, input, expected) => {
    expect(classify(input)).toBe(expected);
  });
});

describe('classify：狀態碼、中止、網路錯誤', () => {
  it.each<[string, ClassifyInput, ReturnType<typeof classify>]>([
    ['404', { status: 404 }, 'http'],
    ['400 帶 JSON 錯誤也標 http', ok('{"errors":[{"message":"x"}]}', { status: 400 }), 'http'],
    ['500', { status: 500, contentType: 'text/html', bodyText: 'oops' }, 'http'],
    ['503', { status: 503 }, 'http'],
    ['200 一般成功', ok('{"ok":true}'), null],
    ['201 一般成功', ok('{"id":1}', { status: 201 }), null],
    ['302 不算', { status: 302 }, null],
    ['status 0 但不是網路錯誤（opaque）不算', { status: 0 }, null],
    ['網路錯誤', { status: 0, networkError: true }, 'network'],
    ['aborted 不算', { status: 0, aborted: true }, null],
    ['aborted 優先於網路錯誤', { status: 0, aborted: true, networkError: true }, null],
    ['aborted 優先於 5xx', { status: 500, aborted: true }, null],
    ['aborted 優先於 GraphQL 錯誤', ok('{"errors":[{"message":"x"}]}', { aborted: true }), null],
  ])('%s', (_name, input, expected) => {
    expect(classify(input)).toBe(expected);
  });
});

describe('isJsonContentType', () => {
  it.each<[string | null, boolean]>([
    ['application/json', true],
    ['application/problem+json', true],
    ['application/graphql-response+json; charset=utf-8', true],
    ['application/vnd.api+json', true],
    ['text/json', false],
    ['application/jsonp', false],
    ['text/html', false],
    [null, false],
  ])('%s → %s', (ct, expected) => {
    expect(isJsonContentType(ct)).toBe(expected);
  });
});

// ───── 疑似業務錯誤（architecture 第 18.3 節，T057）─────

function biz(bodyText: string | null, extra: Partial<BusinessErrorInput> = {}): BusinessErrorInput {
  return { status: 200, contentType: JSON_CT, bodyText, ...extra };
}

describe('detectBusinessError：判為疑似', () => {
  it.each<[string, BusinessErrorInput]>([
    ['success: false', biz('{"success":false}')],
    ['ok: false 帶 msg', biz('{"ok":false,"msg":"x"}')],
    ['status: "error"', biz('{"status":"error"}')],
    ['status: " FAIL "（大小寫與空白）', biz('{"status":" FAIL "}')],
    ['status: "failed"', biz('{"status":"failed"}')],
    ['status: "failure"', biz('{"status":"failure"}')],
    ['error 非空字串', biz('{"error":"invalid_grant"}')],
    ['error 非空物件', biz('{"error":{"reason":"x"}}')],
    ['error: true', biz('{"error":true}')],
    ['error 非空陣列', biz('{"error":["x"]}')],
    ['code 1001＋message', biz('{"code":1001,"message":"Wrong password"}')],
    ['code 字串 E401＋msg', biz('{"code":"E401","msg":"未登入"}')],
    ['errcode＋errmsg', biz('{"errcode":40001,"errmsg":"invalid credential"}')],
    ['code -1', biz('{"code":-1,"message":"x"}')],
    ['code 500', biz('{"code":500,"message":"x"}')],
    ['errorCode＋errorMessage', biz('{"errorCode":"AUTH","errorMessage":"denied"}')],
    ['error_code＋error_message', biz('{"error_code":7,"error_message":"bad"}')],
    ['text/html 但 body 是 JSON', biz('{"code":1,"msg":"fail"}', { contentType: 'text/html' })],
    ['無 Content-Type、body 前有空白', biz('  \n{"code":1,"msg":"fail"}', { contentType: null })],
    ['application/problem+json', biz('{"success":false}', { contentType: 'application/problem+json' })],
    // 老闆實際遇到的格式
    ['老闆實例：code 非成功＋message＋data null', biz('{"code":40100,"message":"登入已過期","data":null}')],
    ['老闆實例：code 字串非成功＋data null', biz('{"code":"1002","message":"參數錯誤","data":null}')],
    ['status 201 也檢查', biz('{"success":false}', { status: 201 })],
  ])('%s', (_name, input) => {
    expect(detectBusinessError(input)).not.toBeNull();
  });
});

describe('detectBusinessError：判為非疑似（誤判防護）', () => {
  it.each<[string, BusinessErrorInput]>([
    ['code 0＋success', biz('{"code":0,"message":"success"}')],
    ['code 200＋OK', biz('{"code":200,"msg":"OK"}')],
    ['code "0000"', biz('{"code":"0000","msg":"x"}')],
    ['code "00"', biz('{"code":"00","msg":"x"}')],
    ['code "SUCCESS"（大小寫）', biz('{"code":"SUCCESS","message":"x"}')],
    ['code " ok "（空白）', biz('{"code":" ok ","message":"x"}')],
    ['code 20000', biz('{"code":20000,"message":"x"}')],
    ['code 0 字串＋其他訊息', biz('{"code":"0","message":"查無資料"}')],
    ['code 1 但訊息為 success', biz('{"code":1,"msg":"success"}')],
    ['code 1 但訊息為 操作成功', biz('{"code":1,"msg":"操作成功"}')],
    ['code 1001 沒有訊息', biz('{"code":1001}')],
    ['code 1001 訊息為空白字串', biz('{"code":1001,"message":"  "}')],
    ['只有 message 沒有 code', biz('{"message":"hello"}')],
    ['error: null', biz('{"error":null}')],
    ['error: ""', biz('{"error":""}')],
    ['error: {}', biz('{"error":{}}')],
    ['error: []', biz('{"error":[]}')],
    ['error: false', biz('{"error":false}')],
    ['success: true', biz('{"success":true}')],
    ['status: "ok"', biz('{"status":"ok"}')],
    ['status 為數字 500 不算 (c)', biz('{"status":500}')],
    ['頂層陣列不判定', biz('[{"success":false}]')],
    ['一般資料', biz('{"id":1,"name":"x"}')],
    ['data 內層錯誤不往下找', biz('{"data":{"success":false,"error":"x"}}')],
    // T058：T057 審查遺留補測
    ['code 與 errcode 都是 0＋msg ok', biz('{"code":0,"errcode":0,"msg":"ok"}')],
    ['Status: "OK"（大寫鍵名）', biz('{"Status":"OK"}')],
  ])('%s', (_name, input) => {
    expect(detectBusinessError(input)).toBeNull();
  });
});

describe('detectBusinessError：err 欄位與別名（技術長追加）', () => {
  it.each<[string, string]>([
    ['err 非空字串', '{"err":"token expired"}'],
    ['err 非 0 數字', '{"err":401}'],
    ['err 負數', '{"err":-1}'],
    ['err 非空物件', '{"err":{"reason":"x"}}'],
    ['ERR 大寫鍵', '{"ERR":"x"}'],
    ['err_code＋err_msg', '{"err_code":7,"err_msg":"bad"}'],
    ['retcode＋msg', '{"retcode":-2,"msg":"x"}'],
    ['ret＋message', '{"ret":1,"message":"系統忙碌"}'],
    ['ERRCODE＋ERRMSG（大寫）', '{"ERRCODE":40001,"ERRMSG":"x"}'],
    ['Code＋Message（首字大寫）', '{"Code":1001,"Message":"Wrong password"}'],
    ['errCode＋error_msg', '{"errCode":"E1","error_msg":"x"}'],
  ])('疑似：%s', (_name, body) => {
    expect(detectBusinessError(biz(body))).not.toBeNull();
  });

  it.each<[string, string]>([
    ['err: null', '{"err":null}'],
    ['err: 0', '{"err":0}'],
    ['err: ""', '{"err":""}'],
    ['err: false', '{"err":false}'],
    ['err: {}', '{"err":{}}'],
    ['ret 0＋msg', '{"ret":0,"msg":"x"}'],
    ['retcode "0"＋msg', '{"retcode":"0","msg":"x"}'],
    ['ERR_CODE 0＋ERR_MSG', '{"ERR_CODE":0,"ERR_MSG":"x"}'],
    ['ret 1 但 err_msg 為 成功', '{"ret":1,"err_msg":"成功"}'],
    ['retcode 只有 code 沒有訊息', '{"retcode":5}'],
  ])('非疑似：%s', (_name, body) => {
    expect(detectBusinessError(biz(body))).toBeNull();
  });

  it.each<[string, string, { code?: string; message?: string }]>([
    ['err_code／err_msg', '{"err_code":7,"err_msg":"bad"}', { code: '7', message: 'bad' }],
    ['retcode／error_msg', '{"retcode":-2,"error_msg":"oops"}', { code: '-2', message: 'oops' }],
    ['ret／msg', '{"ret":3,"msg":"x"}', { code: '3', message: 'x' }],
    ['大寫 ERRCODE／ERRMSG', '{"ERRCODE":40001,"ERRMSG":"y"}', { code: '40001', message: 'y' }],
    ['err 字串當 message', '{"err":"token expired"}', { message: 'token expired' }],
    ['err 物件的 message', '{"err":{"message":"boom"}}', { message: 'boom' }],
    ['err 數字：沒有 code 與訊息', '{"err":401}', {}],
  ])('回傳值：%s', (_name, body, expected) => {
    expect(detectBusinessError(biz(body))).toEqual(expected);
  });
});

describe('detectBusinessError：退件 1 補充', () => {
  it.each<[string, string]>([
    ['空字串 code 跳過、改取 errCode', '{"code":"","errCode":"E401","msg":"未登入"}'],
    ['code 0 但 errcode 非成功', '{"code":0,"errcode":40001,"errmsg":"bad"}'],
    ['Success 首字大寫', '{"Success":false}'],
    ['OK 大寫', '{"OK":false}'],
    ['Status: "Error"', '{"Status":"Error"}'],
  ])('疑似：%s', (_name, body) => {
    expect(detectBusinessError(biz(body))).not.toBeNull();
  });

  it.each<[string, string]>([
    ['空字串 code＋訊息', '{"code":"","message":"查詢完成"}'],
    ['純空白 code＋訊息', '{"code":"   ","message":"查詢完成"}'],
    ['status: "success"', '{"status":"success"}'],
    ['ret 0 無訊息鍵', '{"ret":0}'],
  ])('非疑似：%s', (_name, body) => {
    expect(detectBusinessError(biz(body))).toBeNull();
  });

  it.each<[string, string, { code?: string; message?: string }]>([
    ['空字串 code 跳過', '{"code":"","errCode":"E401","msg":"未登入"}', { code: 'E401', message: '未登入' }],
    ['多個 code 取非成功值', '{"code":0,"errcode":40001,"errmsg":"bad"}', { code: '40001', message: 'bad' }],
    ['success:false 時帶出成功值 code', '{"success":false,"code":"0"}', { code: '0' }],
  ])('回傳值：%s', (_name, body, expected) => {
    expect(detectBusinessError(biz(body))).toEqual(expected);
  });

  it('status NaN → null', () => {
    expect(detectBusinessError({ status: Number.NaN, bodyText: '{"success":false}' })).toBeNull();
  });
});

describe('detectBusinessError：前提', () => {
  it.each<[string, BusinessErrorInput]>([
    ['status 404', biz('{"success":false}', { status: 404 })],
    ['status 304', biz('{"success":false}', { status: 304 })],
    ['status 500', biz('{"code":1,"msg":"fail"}', { status: 500 })],
    ['status 0', biz('{"success":false}', { status: 0 })],
    ['text/plain 且 body 不以 { 開頭', biz('success=false', { contentType: 'text/plain' })],
    ['text/plain 且 body 為陣列', biz('[{"success":false}]', { contentType: 'text/plain' })],
    ['截斷而無法解析', biz('{"success":false,"data":{"a":', { truncated: true })],
    ['bodyText null', biz(null)],
    ['bodyText 空字串', biz('')],
    ['頂層為字串', biz('"error"')],
    ['頂層為數字', biz('1001')],
    ['頂層為 null', biz('null')],
    // T058：字串 "200" 不可被強制轉型放行
    ['status 為字串 "200"', biz('{"success":false}', { status: '200' as unknown as number })],
  ])('%s → null', (_name, input) => {
    expect(detectBusinessError(input)).toBeNull();
  });
});

describe('detectBusinessError：回傳值', () => {
  it('errcode／errmsg 轉成字串', () => {
    expect(detectBusinessError(biz('{"errcode":40001,"errmsg":"invalid credential"}'))).toEqual({
      code: '40001',
      message: 'invalid credential',
    });
  });

  it('老闆實例：code 與 message 都回傳', () => {
    expect(detectBusinessError(biz('{"code":40100,"message":"登入已過期","data":null}'))).toEqual({
      code: '40100',
      message: '登入已過期',
    });
  });

  it('error 物件的 message', () => {
    expect(detectBusinessError(biz('{"error":{"message":"boom"}}'))).toEqual({ message: 'boom' });
  });

  it('error 字串當 message', () => {
    expect(detectBusinessError(biz('{"error":"invalid_grant"}'))).toEqual({ message: 'invalid_grant' });
  });

  it('訊息鍵優先於 error', () => {
    expect(detectBusinessError(biz('{"error":"e","msg":"m"}'))).toEqual({ message: 'm' });
  });

  it('都沒有 code 與訊息時回 {}', () => {
    expect(detectBusinessError(biz('{"success":false}'))).toEqual({});
  });

  it('超長 message 截到 200 字', () => {
    const long = '錯'.repeat(500);
    const result = detectBusinessError(biz(JSON.stringify({ code: 1, message: long })));
    expect(BUSINESS_MESSAGE_CHARS).toBe(200);
    expect(result?.message).toBe('錯'.repeat(200));
  });

  it('超長 code 截到 64 字', () => {
    const long = 'E'.repeat(100);
    const result = detectBusinessError(biz(JSON.stringify({ code: long, message: 'x' })));
    expect(BUSINESS_CODE_CHARS).toBe(64);
    expect(result?.code).toBe('E'.repeat(64));
  });
});

describe('detectBusinessError：不 throw', () => {
  it.each<[string, BusinessErrorInput]>([
    ['bodyText 只有 {', biz('{')],
    ['code 是物件', biz('{"code":{"a":1},"msg":"x"}')],
    ['GraphQL 形狀', biz('{"errors":[{"message":"x"}]}')],
    ['status 非數字', { status: Number.NaN, bodyText: '{"success":false}' }],
    [
      'bodyText 非字串（型別外）',
      { status: 200, bodyText: 123 as unknown as string, contentType: JSON_CT },
    ],
    ['message 非字串', biz('{"code":1,"message":{"a":1}}')],
  ])('%s', (_name, input) => {
    expect(() => detectBusinessError(input)).not.toThrow();
  });

  it('code 是物件時不判為疑似', () => {
    expect(detectBusinessError(biz('{"code":{"a":1},"msg":"x"}'))).toBeNull();
  });

  it('getter 會 throw 的輸入也不 throw', () => {
    const evil = {
      status: 200,
      get bodyText(): string {
        throw new Error('boom');
      },
    } as BusinessErrorInput;
    expect(detectBusinessError(evil)).toBeNull();
  });
});
