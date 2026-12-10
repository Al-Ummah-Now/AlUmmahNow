/** The error group's hourly chart: value axis, hour ticks, empty state (owner report 2026-11-11: charts had no value axis). */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderStatic } from './support/render';
import { formatHour, hourDate } from '../src/i18n/translate';

// tsx compiles the component's JSX to React.createElement (Next uses the automatic runtime)
(globalThis as { React?: unknown }).React = React;
type Chart = typeof import('../src/app/(protected)/errors/ui').HourlyChart;
let HourlyChart: Chart;
let hourTicks: typeof import('../src/app/(protected)/errors/ui').hourTicks;
before(async () => {
  ({ HourlyChart, hourTicks } = await import('../src/app/(protected)/errors/ui'));
});

const hours = (counts: number[]) => counts.map((occurrences, i) => ({ hour: `2026-11-11T${String(i).padStart(2, '0')}`, occurrences }));

function render(counts: number[], locale: 'en' | 'ar' = 'en', axisNote?: string) {
  return renderStatic(React.createElement(HourlyChart as unknown as React.FC<Parameters<Chart>[0]>, {
    hours: hours(counts),
    label: 'Occurrences',
    locale,
    // Pinned to UTC: these tests are about bucket labels, not zones (pages pass the viewer's zone)
    hourLabel: (hour: string) => formatHour(hour, locale, 'UTC'),
    tableLabel: 'Show as table',
    hourHeading: 'Hour',
    countHeading: 'Occurrences',
    emptyText: 'No occurrences in the last 48 hours.',
    axisNote,
  }), locale);
}

const ticks = (html: string) => [...html.matchAll(/data-testid="error-hourly-y-tick">([^<]*)</g)].map((m) => m[1].replace(/[  ]/g, ' '));

describe('HourlyChart', () => {
  it('draws a 0-based value axis with round ticks', () => {
    assert.deepEqual(ticks(render([0, 3, 70, 12])), ['0', '25', '50', '75']);
  });

  it('labels hours on the time axis and in the table, never the raw bucket key', () => {
    const html = render([1, 2, 3, 4, 5, 6]);
    assert.match(html, /data-testid="error-hourly-x-tick">Nov 11, 5 AM</, 'the latest hour is always labelled');
    assert.doesNotMatch(html, />2026-11-11T0\d</);
    assert.match(html, /<details/);
  });

  it('labels hours evenly apart, counted back from the latest (AUDIT-2: no 8/7/8-hour gaps)', () => {
    assert.deepEqual(hourTicks(48), [11, 23, 35, 47]);
    assert.deepEqual(hourTicks(24), [5, 11, 17, 23]);
    assert.deepEqual(hourTicks(0), []);
  });

  it('says under the axis which zone its hours are in', () => {
    assert.match(render([1, 2], 'en', 'Times in EST'), /data-testid="error-hourly-zone">Times in EST</);
    assert.doesNotMatch(render([1, 2]), /error-hourly-zone/);
  });

  it('keeps the axis and says so when there were no occurrences', () => {
    const html = render([0, 0, 0]);
    assert.deepEqual(ticks(html), ['0', '1']);
    assert.match(html, /data-testid="error-hourly-empty"/);
  });

  it('gives every bar a tooltip with its hour and count, in words and the reader’s digits', () => {
    const tips = (html: string) => [...html.matchAll(/data-tip="([^"]*)"/g)].map((m) => m[1]);
    const en = tips(render([1, 0, 12]));
    assert.equal(en.length, 3);
    assert.match(en[0], /1 occurrence$/);
    assert.match(en[2], /12 occurrences$/);
    assert.match(render([1, 2]), /class="aun-chart-tips[^"]*"[^>]*data-testid="error-hourly-bars"/);
    const ar = tips(render([1, 2, 12], 'ar'));
    assert.match(ar[0], /مرة واحدة$/);
    assert.match(ar[2], /١٢ مرة$/);
  });

  it('uses Arabic digits in Arabic', () => {
    assert.ok(ticks(render([0, 40], 'ar')).includes('٢٠'));
  });

  it('parses hour bucket keys', () => {
    assert.equal(hourDate('2026-11-11T14').toISOString(), '2026-11-11T14:00:00.000Z');
  });
});

describe('platform names', () => {
  it('names a browser or OS in the reader’s words and digits; unknown names stay as written', async () => {
    const { platformName } = await import('../src/app/(protected)/errors/ui');
    const { createTranslator } = await import('../src/i18n/translate');
    assert.equal(platformName(createTranslator('ar'), 'ar', 'Windows 11'), 'ويندوز ١١');
    assert.equal(platformName(createTranslator('ar'), 'ar', 'Chrome'), 'كروم');
    assert.equal(platformName(createTranslator('en'), 'en', 'Windows 11'), 'Windows 11');
    assert.equal(platformName(createTranslator('ar'), 'ar', 'Tizen'), 'Tizen');
  });
});
