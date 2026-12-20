import { renderToString } from 'react-dom/server';
import { MarkdownEditor } from './markdown-editor';

jest.mock('./editor.css', () => ({}));
jest.mock('./image-picker-dialog', () => ({ ImagePickerDialog: () => null }));
jest.mock('./mermaid-block', () => ({ MermaidBlock: () => null }));

function renderEditor(view: 'edit' | 'split') {
  return renderToString(
    <MarkdownEditor
      value="Article"
      onChange={jest.fn()}
      view={view}
      onViewChange={jest.fn()}
      companyId="company-1"
    />,
  );
}

it.each(['edit', 'split'] as const)('prerenders %s without browser storage', (view) => {
  const html = renderEditor(view);
  expect(html).toContain('id="editor"');
  expect(html.includes('id="preview"')).toBe(view === 'split');
});

it.each(['edit', 'split'] as const)('keeps initial %s markup stable with saved or blocked storage', (view) => {
  const html = renderEditor(view);
  const getItem = jest.fn((key: string) =>
    JSON.stringify(key.endsWith(':preview') ? { editor: 65, preview: 35 } : { editor: 100 }),
  );
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem } },
  });
  try {
    expect(renderEditor(view)).toBe(html);
    expect(getItem).toHaveBeenCalled();
    getItem.mockImplementation(() => {
      throw new Error('Storage blocked');
    });
    expect(renderEditor(view)).toBe(html);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
});
