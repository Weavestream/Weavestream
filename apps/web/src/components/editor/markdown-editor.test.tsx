/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { useState } from 'react';
import { undo } from '@codemirror/commands';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import { highlightTree, tags as t } from '@lezer/highlight';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiFetch } from '../../lib/api';
import { MarkdownEditor, markdownHighlightStyle, type MarkdownViewMode } from './markdown-editor';

jest.mock('./editor.css', () => ({}));

jest.mock('./mermaid-block', () => ({
  MermaidBlock: ({ source }: { source: string }) => <div data-testid="diagram">{source}</div>,
}));

jest.mock('react-resizable-panels', () => ({
  Group: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Panel: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  Separator: () => <div data-separator="true" />,
  useDefaultLayout: () => ({
    defaultLayout: undefined,
    onLayoutChanged: jest.fn(),
  }),
}));

jest.mock('./image-picker-dialog', () => ({
  ImagePickerDialog: () => null,
}));

jest.mock('../../lib/api', () => ({ apiFetch: jest.fn() }));

const mockSearch = jest.mocked(apiFetch);
const item = {
  title: 'CW_CORE-SWITCH01',
  companyName: 'Example',
  companyId: 'company-1',
  id: 'item-1',
  kind: 'asset',
};

describe('MarkdownEditor internal links', () => {
  function openPicker() {
    fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
    const input = screen.getByRole('textbox', { name: 'Search this company' });
    expect(input).toHaveFocus();
    return input;
  }

  it.each(['asset', 'article', 'password'])(
    'inserts a %s link inline and undoes in one step',
    async (kind) => {
      mockSearch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [{ ...item, kind }] },
      });
      const { container } = render(<ArticleEditor />);
      fireEvent.click(screen.getByRole('button', { name: 'Split' }));
      const editor = EditorView.findFromDOM(container.querySelector('.cm-content')!)!;
      act(() => editor.dispatch({ selection: { anchor: 6 } }));
      const input = openPicker();
      fireEvent.change(input, { target: { value: 'CW_CORE-SW' } });
      fireEvent.click(await screen.findByRole('option', { name: /CW_CORE-SWITCH01/ }));

      expect(mockSearch).toHaveBeenCalledWith(
        '/search/mentions?q=CW_CORE-SW&companyId=company-1',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      const href = `/admin/companies/company-1/${kind}s/item-1`;
      expect(editor.state.doc.toString()).toBe(`Before[CW\\_CORE-SWITCH01](${href})After`);
      expect(screen.getByRole('link', { name: item.title })).toHaveAttribute('href', href);
      expect(editor.contentDOM).toHaveFocus();
      expect(editor.state.selection.main.head).toBe(editor.state.doc.length - 5);
      act(() => {
        undo(editor);
      });
      expect(editor.state.doc.toString()).toBe('BeforeAfter');
    },
  );

  it('navigates with the keyboard and treats markup in the chosen name as text', async () => {
    const title = 'Rack [A](https://example.org) **one** | \\desk';
    mockSearch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { items: [item, { ...item, title, id: 'item-2' }] },
    });
    const { container } = render(<ArticleEditor />);
    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    const editor = EditorView.findFromDOM(container.querySelector('.cm-content')!)!;
    act(() => editor.dispatch({ selection: { anchor: 6, head: 11 } }));
    const input = openPicker();
    fireEvent.change(input, { target: { value: 'rack' } });
    await screen.findByRole('option', { name: /Rack/ });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('link')).toHaveTextContent(title);
    expect(screen.getByRole('link')).toHaveAttribute(
      'href',
      '/admin/companies/company-1/assets/item-2',
    );
    expect(editor.state.doc.toString()).not.toContain('After');
  });

  it('ignores a superseded search and excludes results from another company', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mockSearch
      .mockImplementationOnce(async () => {
        await pending;
        return { ok: true, status: 200, data: { items: [] } };
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [item, { ...item, companyId: 'other', title: 'Outside' }] },
      });
    render(<ArticleEditor />);
    const input = openPicker();
    fireEvent.change(input, { target: { value: 'old query' } });
    await waitFor(() =>
      expect(mockSearch).toHaveBeenCalledWith(
        '/search/mentions?q=old+query&companyId=company-1',
        expect.anything(),
      ),
    );
    fireEvent.change(input, { target: { value: 'switch' } });
    const result = await screen.findByRole('option', { name: /CW_CORE-SWITCH01/ });
    expect(screen.queryByText('Outside')).toBeNull();
    await act(async () => {
      finish();
    });
    expect(result).toBeInTheDocument();
  });

  it('distinguishes failure from no matches and cancels without changing the source', async () => {
    mockSearch.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { items: [] },
    });
    const { container } = render(<ArticleEditor />);
    const input = openPicker();
    fireEvent.change(input, { target: { value: 'server' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Search failed');
    fireEvent.change(input, { target: { value: 'switch' } });
    expect(await screen.findByText(/No matches/)).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.querySelector('.cm-content')).toHaveTextContent('BeforeAfter');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.queryByRole('button', { name: 'Insert link' })).toBeNull();
  });
});

function ArticleEditor() {
  const [value, setValue] = useState('BeforeAfter');
  const [view, setView] = useState<MarkdownViewMode>('edit');
  return (
    <MarkdownEditor
      value={value}
      onChange={setValue}
      view={view}
      onViewChange={setView}
      companyId="company-1"
    />
  );
}

describe('MarkdownEditor diagrams', () => {
  it.each([
    ['Network topology', 'Firewall'],
    ['Flowchart', 'Service online?'],
    ['Sequence diagram', 'sequenceDiagram'],
    ['Entity relationship diagram', 'erDiagram'],
    ['State diagram', 'stateDiagram-v2'],
  ])('inserts %s at the cursor, previews it and preserves undo', (label, marker) => {
    const { container } = render(<ArticleEditor />);
    const editor = EditorView.findFromDOM(container.querySelector('.cm-content')!)!;
    act(() => {
      editor.dispatch({
        changes: { from: 6, insert: '!' },
        selection: { anchor: 7 },
        userEvent: 'input.type',
      });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Insert diagram' }));
    fireEvent.click(screen.getByRole('menuitem', { name: label }));

    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByTestId('diagram')).toHaveTextContent(marker);
    expect(editor.state.doc.toString()).toMatch(/^Before!\n```mermaid\n[\s\S]+\n```\nAfter$/);
    expect(editor.contentDOM).toHaveFocus();
    act(() => {
      undo(editor);
    });
    expect(editor.state.doc.toString()).toBe('Before!After');
    expect(screen.queryByTestId('diagram')).toBeNull();
  });

  it('replaces selected text in Split and leaves the caret below the closing fence', () => {
    const { container } = render(<ArticleEditor />);
    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    const editor = EditorView.findFromDOM(container.querySelector('.cm-content')!)!;
    act(() => editor.dispatch({ selection: { anchor: 6, head: 11 } }));
    fireEvent.click(screen.getByRole('button', { name: 'Insert diagram' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Flowchart' }));
    act(() => editor.dispatch(editor.state.replaceSelection('Next paragraph')));
    expect(editor.state.doc.toString()).toMatch(
      /^Before\n```mermaid\n[\s\S]+\n```\nNext paragraph$/,
    );
    expect(screen.getByTestId('diagram')).toBeInTheDocument();
  });

  it('can dismiss the menu without inserting and hides insertion controls in Preview', () => {
    render(<ArticleEditor />);
    const trigger = screen.getByRole('button', { name: 'Insert diagram' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(trigger).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.queryByRole('button', { name: 'Insert diagram' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Insert image' })).toBeNull();
    expect(screen.getByText('BeforeAfter')).toBeInTheDocument();
  });
});

describe('MarkdownEditor split view', () => {
  it('labels only the preview pane', () => {
    const { container } = render(
      <MarkdownEditor
        value="# Heading"
        onChange={jest.fn()}
        view="split"
        onViewChange={jest.fn()}
        companyId="company-1"
      />,
    );

    const pills = container.querySelectorAll('.sd-md-preview-pill');
    expect(pills).toHaveLength(1);
    const pill = pills.item(0);
    expect(pill).toHaveTextContent('Preview');
    expect(pill).not.toHaveTextContent('Edit');
    expect(pill.parentElement).toHaveClass('sd-md-split-workspace');
  });
});

type HighlightedSegment = {
  text: string;
  base: boolean;
  strong: boolean;
};

function highlightedSegments(source: string): HighlightedSegment[] {
  const baseClass = markdownHighlightStyle.style([]);
  const strongClass = markdownHighlightStyle
    .style([t.strong])
    ?.split(' ')
    .find((className) => className !== baseClass);
  if (!baseClass || !strongClass) throw new Error('Markdown emphasis styles are incomplete');

  const segments: HighlightedSegment[] = [];
  highlightTree(
    markdownLanguage.parser.parse(source),
    markdownHighlightStyle,
    (from, to, classes) => {
      const classNames = classes.split(' ');
      segments.push({
        text: source.slice(from, to),
        base: classNames.includes(baseClass),
        strong: classNames.includes(strongClass),
      });
    },
  );
  return segments;
}

describe('MarkdownEditor emphasis highlighting', () => {
  it.each([
    ['complete span', '**bold** after', '**bold**', ' after'],
    [
      'multiple spans and adjacent punctuation',
      '**one** and **two**, done',
      '**one****two**',
      ' and , done',
    ],
    ['incomplete span', '**unfinished', '', '**unfinished'],
    ['multiline span', '**first\nsecond** tail', '**first\nsecond**', ' tail'],
  ])(
    'keeps strong styling inside markers for a %s',
    (_label, source, expectedStrong, expectedPlain) => {
      const segments = highlightedSegments(source);
      expect(segments.every((segment) => segment.base)).toBe(true);
      expect(
        segments
          .filter((segment) => segment.strong)
          .map((segment) => segment.text)
          .join(''),
      ).toBe(expectedStrong);
      expect(
        segments
          .filter((segment) => !segment.strong)
          .map((segment) => segment.text)
          .join(''),
      ).toBe(expectedPlain);
    },
  );

  it('does not apply the accent color to an entire list item', () => {
    // Lezer applies `t.list` to the whole list-item subtree, not just its
    // marker. Styling that tag therefore paints all text after `**` with
    // the accent color even though the emphasis range closed correctly.
    const baseClass = markdownHighlightStyle.style([]);
    expect(markdownHighlightStyle.style([t.list])).toBe(baseClass);

    const source = '- **Active Directory Services**: The server hosts the Root Domain.';
    const segments = highlightedSegments(source);
    expect(
      segments
        .filter((segment) => segment.strong)
        .map((segment) => segment.text)
        .join(''),
    ).toBe('**Active Directory Services**');
    expect(
      segments
        .filter((segment) => !segment.strong)
        .map((segment) => segment.text)
        .join(''),
    ).toBe('- : The server hosts the Root Domain.');
  });
});
