import assert from 'node:assert/strict';
import test, { before, mock } from 'node:test';

import React, { act, memo } from 'react';
import { createRoot } from 'react-dom/client';

let params: Record<string, string | string[] | undefined> = {};
const toggles = new Map<string, (next: boolean) => void>();
const renderCounts = new Map<string, number>();

mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
  },
});
mock.module('expo-router', {
  namedExports: {
    useIsFocused: () => true,
    useLocalSearchParams: () => params,
    useSegments: () => ['native'],
    useRouter: () => ({ push() {} }),
    useNavigation: () => ({
      setParams(patch: Record<string, string | string[] | undefined>) {
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) delete params[key];
          else params[key] = value;
        }
      },
    }),
  },
});
mock.module('./view-state-filters', {
  namedExports: { bindViewStateFilters: () => () => {} },
});

/** Minimal DOM container shim sufficient to mount a real React 19 `createRoot` fiber tree in Node. */
function installMinimalDom() {
  class FakeNode {
    nodeType: number;
    nodeName: string;
    tagName?: string;
    nodeValue: string | null = null;
    parentNode: FakeNode | null = null;
    childNodes: FakeNode[] = [];
    ownerDocument: FakeDocument | null = null;
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    constructor(nodeType: number, nodeName: string, doc: FakeDocument | null) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = doc;
      if (nodeType === 1) this.tagName = nodeName.toUpperCase();
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get textContent(): string {
      if (this.nodeType === 3) return this.nodeValue ?? '';
      return this.childNodes.map((child) => child.textContent).join('');
    }
    set textContent(value: string) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
      if (value) this.appendChild(new FakeNode(3, '#text', this.ownerDocument));
      if (this.childNodes[0]) this.childNodes[0].nodeValue = value;
    }
    appendChild(child: FakeNode) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: FakeNode, beforeNode: FakeNode | null) {
      if (!beforeNode) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(beforeNode);
      child.parentNode = this;
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child: FakeNode) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, String(value));
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class FakeDocument extends FakeNode {
    documentElement: FakeNode;
    body: FakeNode;
    activeElement: FakeNode | null = null;
    defaultView: unknown;
    constructor() {
      super(9, '#document', null);
      this.ownerDocument = this;
      this.documentElement = new FakeNode(1, 'html', this);
      this.body = new FakeNode(1, 'body', this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(tag: string) {
      return new FakeNode(1, tag.toUpperCase(), this);
    }
    createTextNode(text: string) {
      const node = new FakeNode(3, '#text', this);
      node.nodeValue = String(text);
      return node;
    }
    createComment(text: string) {
      const node = new FakeNode(8, '#comment', this);
      node.nodeValue = String(text);
      return node;
    }
  }

  const doc = new FakeDocument();
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    Node: FakeNode,
    HTMLElement: FakeNode,
    HTMLIFrameElement: FakeNode,
    Element: FakeNode,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({}),
  };
  doc.defaultView = win;
  const g = globalThis as Record<string, unknown>;
  const prev = {
    window: g.window,
    document: g.document,
    Node: g.Node,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.window = win;
  g.document = doc;
  g.Node = FakeNode;
  g.HTMLElement = FakeNode;
  g.HTMLIFrameElement = FakeNode;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return {
    container: container as unknown as Element,
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

let ViewStateProvider: typeof import('./view-state').ViewStateProvider;
let useViewToggle: typeof import('./view-state').useViewToggle;

before(async () => {
  const mod = await import('./view-state');
  ViewStateProvider = mod.ViewStateProvider;
  useViewToggle = mod.useViewToggle;
});

test('toggling one useViewToggle card re-renders only that card, not sibling cards', async (t) => {
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });

  const Card = memo(function Card({ id }: { id: string }) {
    renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);
    const [open, setOpen] = useViewToggle(`card:${id}`);
    toggles.set(id, (next) => setOpen(next));
    return React.createElement('div', null, `${id}:${String(open)}`);
  });

  params = {};
  renderCounts.clear();
  toggles.clear();

  act(() => {
    root.render(
      React.createElement(
        ViewStateProvider,
        null,
        Array.from({ length: 50 }, (_, i) => React.createElement(Card, { key: i, id: `c${i}` })),
      ),
    );
  });
  for (let i = 0; i < 50; i += 1) {
    assert.equal(renderCounts.get(`c${i}`), 1);
  }
  assert.ok((dom.container.textContent ?? '').includes('c17:false'));
  renderCounts.clear();

  act(() => {
    toggles.get('c17')!(true);
  });

  assert.equal(renderCounts.get('c17'), 1, 'toggled card must re-render once');
  const totalOtherRenders = [...renderCounts.entries()]
    .filter(([id]) => id !== 'c17')
    .reduce((sum, [, count]) => sum + count, 0);
  assert.equal(totalOtherRenders, 0, 'all 49 sibling cards must not re-render');
  assert.ok((dom.container.textContent ?? '').includes('c17:true'));
  assert.ok((dom.container.textContent ?? '').includes('c18:false'));
});
