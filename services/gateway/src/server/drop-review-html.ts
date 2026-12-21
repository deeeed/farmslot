// The static copy of an HTML drop that a review frame shows: the author's markup and styles, with
// everything that runs, loads a document, submits or navigates taken out. The response policy
// (`dropReviewCsp`) and the frame's sandbox forbid the same things again.
import { setImmediate } from 'node:timers/promises';

import { Parser } from 'htmlparser2';

/** Removed with their content. An inert placeholder keeps `:nth-child` and sibling rules true. */
const REMOVED = new Set(
  (
    'script noscript iframe frame frameset object embed applet portal fencedframe noembed ' +
    'noframes base meta link animate animatecolor animatemotion animatetransform set discard'
  ).split(' '),
);
/** Raw-text elements the browser reads differently from the parser; shown as preformatted text. */
const PREFORMATTED = new Set(['xmp', 'plaintext', 'listing']);
const VOID = new Set(
  'area base br col embed hr img input keygen link meta param source track wbr'.split(' '),
);
const META_NAMES = new Set(['viewport', 'color-scheme', 'theme-color']);

const REMOVED_ATTRIBUTES = new Set(
  (
    'srcdoc action form formaction formmethod formtarget formenctype target ping download autofocus ' +
    'autoplay nonce integrity manifest http-equiv shadowrootmode background'
  ).split(' '),
);
const LINKS = new Set(['a', 'area']);
/** Form fields. `form=""` leaves them without a form: nothing can submit, or hide a form's own API. */
const FIELDS = new Set(['button', 'fieldset', 'input', 'output', 'select', 'textarea']);
/** Elsewhere a `name` can stand in for a property of `document`, such as `body`. */
const NAMED = new Set([...FIELDS, 'map', 'details']);
const HREFS = new Set(['href', 'xlink:href']);
const SOURCES = new Set(['src', 'srcset', 'imagesrcset', 'poster', 'data', 'lowsrc', 'dynsrc']);

const TAG_NAME = /^[a-z][^\s<>/"'=\0]*$/u;
const ATTRIBUTE_NAME = /^[^\s<>/"'=\0]+$/u;
const DATA_IMAGE = /^\s*data:image\//iu;
const PLAIN_DOCTYPE = /^!doctype\s+html[\w\s"'/:.+-]*$/iu;

const PLACEHOLDER = '<template></template>';
const CHUNK = 64 * 1024;
/** Browsers stop nesting at this depth too. The parser's work per tag grows with its depth. */
const DEPTH_MAX = 512;

export class DropNestingError extends Error {
  constructor() {
    super(`A static review shows pages nested at most ${DEPTH_MAX} elements deep`);
  }
}

function escapeText(text: string): string {
  return text
    .replaceAll('\0', '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const escapeAttribute = (value: string) => escapeText(value).replaceAll('"', '&quot;');

/** A CSS escape for `<` wherever it could open a tag, also for an SVG `<style>`, read as markup. */
const inertCss = (css: string) => css.replaceAll('\0', '').replace(/<(?=[a-z/!?])/giu, '\\3c ');

/** The value to keep, or undefined to leave the attribute out. */
function staticAttribute(tag: string, name: string, value: string): string | undefined {
  if (name.startsWith('on') || REMOVED_ATTRIBUTES.has(name) || !ATTRIBUTE_NAME.test(name))
    return undefined;
  if (name === 'name' && !NAMED.has(tag)) return undefined;
  if (HREFS.has(name)) {
    if (value.trim().startsWith('#')) return value.trim();
    // A link keeps its look (`a:link`) but goes nowhere.
    if (LINKS.has(tag)) return '#';
    return DATA_IMAGE.test(value) ? value : undefined;
  }
  if (SOURCES.has(name)) return DATA_IMAGE.test(value) ? value : undefined;
  return value;
}

function openTag(tag: string, attributes: Record<string, string>): string {
  let out = `<${tag}`;
  for (const [name, value] of Object.entries(attributes)) {
    const kept = staticAttribute(tag, name, value);
    if (kept !== undefined) out += ` ${name}="${escapeAttribute(kept)}"`;
  }
  return FIELDS.has(tag) ? `${out} form="">` : `${out}>`;
}

/** `meta` that only describes the page, and a stylesheet the drop carries inline. */
function keptVoid(tag: string, attributes: Record<string, string>): string | undefined {
  if (tag === 'meta') {
    const name = attributes.name?.trim().toLowerCase() ?? '';
    if ('http-equiv' in attributes || !META_NAMES.has(name)) return undefined;
    return `<meta name="${name}" content="${escapeAttribute(attributes.content ?? '')}">`;
  }
  if (tag !== 'link' || attributes.rel?.trim().toLowerCase() !== 'stylesheet') return undefined;
  const href = attributes.href?.trim() ?? '';
  if (!/^data:text\/css[;,]/iu.test(href)) return undefined;
  const media = attributes.media ? ` media="${escapeAttribute(attributes.media)}"` : '';
  return `<link rel="stylesheet" href="${escapeAttribute(href)}"${media}>`;
}

/**
 * On an image a form may own: its id can stand in for one of the form's methods. `<image>` is an
 * HTML image or an SVG one depending on how a browser parses the copy, so the frame decides.
 */
export const DROP_FORM_IMAGE = 'data-farmslot-form-image';

interface CheckedRadio {
  /** Where its tag is in the output. */
  at: number;
  /** The form around it, or empty. */
  form: string;
  attributes: Record<string, string>;
}

const isCheckedRadio = ({ type, name, checked }: Record<string, string | undefined>) =>
  Boolean(name) && checked !== undefined && type?.toLowerCase() === 'radio';

/** Rebuilds markup from parser events, so nothing of the source is copied through unread. */
class StaticCopy {
  doctype = '';
  private readonly out: string[] = [];
  private started = false;
  private depth = 0;
  private removed = 0;
  private css: string | undefined;
  private forms = 0;
  private form = '';
  /** The form around each open `<template>`: its content is a document of its own, never shown. */
  private readonly templates: string[] = [];
  private readonly formIds = new Set<string>();
  private readonly checked: CheckedRadio[] = [];

  get html(): string {
    this.settleRadios();
    return this.out.join('');
  }

  /**
   * Fields lose their form, so groups with one name in several forms would become one and keep a
   * single checked radio. Each keeps its own, the last as in a browser; a clashing one goes unnamed.
   */
  private settleRadios(): void {
    const last = new Map<string, CheckedRadio>();
    for (const radio of this.checked) {
      const { form } = radio.attributes;
      const named = form !== undefined && this.formIds.has(form) ? `#${form}` : '';
      const owner = form === undefined ? radio.form : named;
      const group = JSON.stringify([owner, radio.attributes.name]);
      const earlier = last.get(group);
      if (earlier) delete earlier.attributes.checked;
      last.set(group, radio);
    }
    const names = new Set<string>();
    for (const { attributes } of last.values()) {
      if (names.has(attributes.name!)) delete attributes.name;
      else names.add(attributes.name!);
    }
    for (const { at, attributes } of this.checked) this.out[at] = openTag('input', attributes);
  }

  readonly handler = {
    onprocessinginstruction: (name: string, data: string): void => {
      if (name !== '!doctype' || this.started) return;
      this.started = true;
      this.doctype = PLAIN_DOCTYPE.test(data) ? `<${data}>` : '';
    },
    onopentag: (tag: string, attributes: Record<string, string>): void => {
      this.started = true;
      this.depth += 1;
      if (this.depth > DEPTH_MAX) throw new DropNestingError();
      if (this.removed > 0 || REMOVED.has(tag) || !TAG_NAME.test(tag)) {
        if (this.removed === 0) this.out.push(keptVoid(tag, attributes) ?? PLACEHOLDER);
        this.removed += 1;
        return;
      }
      const shown = this.templates.length === 0;
      if (tag === 'form' && !this.form) {
        this.form = attributes.id ? `#${attributes.id}` : `${(this.forms += 1)}`;
        if (attributes.id && shown) this.formIds.add(attributes.id);
      }
      if (tag === 'template') {
        this.templates.push(this.form);
        this.form = '';
      }
      if (shown && tag === 'input' && isCheckedRadio(attributes))
        this.checked.push({ at: this.out.length, form: this.form, attributes });
      if (this.form && attributes.id && (tag === 'img' || tag === 'image'))
        attributes[DROP_FORM_IMAGE] = '';
      this.out.push(openTag(PREFORMATTED.has(tag) ? 'pre' : tag, attributes));
      if (tag === 'style') this.css = '';
    },
    ontext: (text: string): void => {
      if (this.removed > 0) return;
      this.started ||= text.trim() !== '';
      if (this.css !== undefined) this.css += text;
      else this.out.push(escapeText(text));
    },
    onclosetag: (tag: string): void => {
      this.depth -= 1;
      if (this.removed > 0) {
        this.removed -= 1;
        return;
      }
      if (this.css !== undefined) {
        this.out.push(inertCss(this.css));
        this.css = undefined;
      }
      if (tag === 'form') this.form = '';
      if (tag === 'template') this.form = this.templates.pop() ?? '';
      if (!VOID.has(tag)) this.out.push(`</${PREFORMATTED.has(tag) ? 'pre' : tag}>`);
    },
  };
}

export interface StaticReviewHtml {
  /** The author's doctype, or empty: a page without one keeps its quirks layout. */
  doctype: string;
  html: string;
}

export async function staticReviewHtml(source: string): Promise<StaticReviewHtml> {
  const copy = new StaticCopy();
  const parser = new Parser(copy.handler, { decodeEntities: true });
  // A drop can be 5 MB; yield between chunks so parsing cannot hold up gateway requests.
  for (let offset = 0; offset < source.length; offset += CHUNK) {
    parser.write(source.slice(offset, offset + CHUNK));
    if (offset + CHUNK < source.length) await setImmediate();
  }
  parser.end();
  return { doctype: copy.doctype, html: copy.html };
}
