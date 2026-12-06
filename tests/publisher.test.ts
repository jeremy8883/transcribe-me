import { describe, expect, it } from 'vitest';
import { kindOf, parsePublisherTranscript, parseTimestamp, rankTranscriptRefs } from '../src/transcripts/publisher.ts';

describe('parseTimestamp', () => {
  it('parses common forms', () => {
    expect(parseTimestamp('01:02:03.500')).toBe(3723.5);
    expect(parseTimestamp('02:03,25')).toBe(123.25);
    expect(parseTimestamp('1:02:03')).toBe(3723);
    expect(parseTimestamp('nope')).toBeNull();
  });
});

describe('rankTranscriptRefs', () => {
  const refs = [
    { url: 'https://x/t.html', type: 'text/html' },
    { url: 'https://x/t.json', type: 'application/json' },
    { url: 'https://x/t.srt', type: 'application/x-subrip' },
    { url: 'https://x/t-es.vtt', type: 'text/vtt', language: 'es' },
    { url: 'https://x/t.vtt', type: 'text/vtt', language: 'en-US' },
    { url: 'https://x/t.pdf', type: 'application/pdf' },
  ];
  it('prefers timestamped formats and filters language', () => {
    expect(rankTranscriptRefs(refs, 'en').map((r) => r.url)).toEqual([
      'https://x/t.vtt',
      'https://x/t.srt',
      'https://x/t.json',
      'https://x/t.html',
    ]);
  });
  it('detects kind from extension when the type is vague', () => {
    expect(kindOf({ url: 'https://x/a.vtt?sig=1', type: 'application/octet-stream' })).toBe('vtt');
  });
});

describe('parsePublisherTranscript', () => {
  it('parses VTT with voices and merges short cues', () => {
    const vtt = `WEBVTT

1
00:00:00.000 --> 00:00:02.000
<v Alice>Hello there,

00:00:02.000 --> 00:00:04.000 align:start
<v Alice>and welcome &amp; hi.</v>

00:00:04.000 --> 00:00:07.000
<v Bob>Thanks Alice.`;
    const r = parsePublisherTranscript(vtt, 'vtt');
    expect(r.hasTimestamps).toBe(true);
    expect(r.segments).toEqual([
      { start: 0, end: 4, text: 'Alice: Hello there, and welcome & hi.' },
      { start: 4, end: 7, text: 'Bob: Thanks Alice.' },
    ]);
  });

  it('parses SRT', () => {
    const srt = `1\r\n00:00:01,000 --> 00:00:03,500\r\nFirst line\r\nwraps here.\r\n\r\n2\r\n00:00:10,000 --> 00:00:12,000\r\nSecond.\r\n`;
    expect(parsePublisherTranscript(srt, 'srt').segments).toEqual([
      { start: 1, end: 12, text: 'First line wraps here. Second.' },
    ]);
  });

  it('breaks merged segments after a sentence once long enough', () => {
    const srt = `1\n00:00:00,000 --> 00:00:07,000\nA long sentence.\n\n2\n00:00:07,000 --> 00:00:09,000\nNext one.\n`;
    expect(parsePublisherTranscript(srt, 'srt').segments).toHaveLength(2);
  });

  it('parses Podcasting 2.0 JSON', () => {
    const json = JSON.stringify({
      version: '1.0.0',
      segments: [
        { speaker: 'Host', startTime: 0.5, endTime: 1.0, body: 'Hi' },
        { speaker: 'Host', startTime: 1.0, endTime: 2.0, body: 'everyone.' },
        { speaker: 'Guest', startTime: 2.0, endTime: 3.0, body: 'Hello!' },
      ],
    });
    expect(parsePublisherTranscript(json, 'json').segments).toEqual([
      { start: 0.5, end: 2, text: 'Host: Hi everyone.' },
      { start: 2, end: 3, text: 'Guest: Hello!' },
    ]);
  });

  it('parses timestamped HTML', () => {
    const html = `<html><head><style>p{}</style></head><body>
      <p><cite>Jane:</cite> <time>00:00</time> Welcome to the show.</p>
      <p><cite>Sam:</cite> <time>00:45</time> Glad to be here.</p>
      <p><cite>Jane:</cite> <time>01:02:03</time> Late &amp; final.</p></body></html>`;
    const r = parsePublisherTranscript(html, 'html');
    expect(r.hasTimestamps).toBe(true);
    expect(r.segments).toEqual([
      { start: 0, end: 45, text: 'Jane: Welcome to the show.' },
      { start: 45, end: 3723, text: 'Sam: Glad to be here.' },
      { start: 3723, end: 3723, text: 'Jane: Late & final.' },
    ]);
  });

  it('parses untimestamped HTML as paragraphs', () => {
    const r = parsePublisherTranscript('<p>One.</p><p>Two.</p>', 'html');
    expect(r.hasTimestamps).toBe(false);
    expect(r.segments.map((s) => s.text)).toEqual(['One.', 'Two.']);
  });

  it('parses plain text with leading timestamps', () => {
    const r = parsePublisherTranscript('[00:00:05] Start here.\n[00:01:00] Then this.\ncontinued line', 'text');
    expect(r.hasTimestamps).toBe(true);
    expect(r.segments).toEqual([
      { start: 5, end: 60, text: 'Start here.' },
      { start: 60, end: 60, text: 'Then this. continued line' },
    ]);
  });

  it('detects SRT served as text/plain', () => {
    const r = parsePublisherTranscript('1\n00:00:01,000 --> 00:00:02,000\nHi.\n', 'text');
    expect(r).toEqual({ hasTimestamps: true, segments: [{ start: 1, end: 2, text: 'Hi.' }] });
  });
});
