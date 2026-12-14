import { describe, expect, test } from 'bun:test';
import { detectLocale, setLocale, t, typeHint, typeName } from '../panel/i18n.ts';

describe('panel copy', () => {
  test('Chinese locales select the Chinese catalog', () => {
    expect(detectLocale('zh-CN')).toBe('zh');
    expect(detectLocale('zh-TW')).toBe('zh');
    expect(detectLocale('ZH')).toBe('zh');
  });

  test('other and missing locales read as English', () => {
    expect(detectLocale('en-US')).toBe('en');
    expect(detectLocale('fr')).toBe('en');
    expect(detectLocale(null)).toBe('en');
    expect(detectLocale(undefined)).toBe('en');
  });

  test('strings interpolate values and plural counts in English', () => {
    setLocale('en-US');
    expect(t('count.rule', { count: 1 })).toBe('1 rule');
    expect(t('count.rule', { count: 3 })).toBe('3 rules');
    expect(t('project.lastWritten', { time: 'just now', count: 2 }))
      .toBe('Last written just now to 2 directories');
    expect(t('project.droppedTitle', { count: 1 }))
      .toBe('1 rule does not fit the budget');
  });

  test('Chinese copy drops the plural branch and keeps values', () => {
    setLocale('zh-CN');
    expect(t('count.rule', { count: 3 })).toBe('3 条规则');
    expect(t('project.lastWritten', { time: '刚刚', count: 2 }))
      .toBe('上次写入：刚刚，共 2 个目录');
    expect(t('error.serviceHttp', { status: 502 })).toBe('规则服务返回 HTTP 502。');
  });

  test('type labels and hints come from the active locale', () => {
    setLocale('zh-CN');
    expect(typeName('required')).toBe('必须');
    expect(typeHint('preferred')).toBe('推荐做法，不强制');
    setLocale('en');
    expect(typeName('required')).toBe('Required');
    expect(typeHint('preferred')).toBe('preferred, not required');
  });

  test('an unknown key never leaks an undefined value', () => {
    setLocale('zh');
    expect(t('app.title')).toBe('规则');
    expect(t('project.noRules')).toContain('规则');
  });
});
