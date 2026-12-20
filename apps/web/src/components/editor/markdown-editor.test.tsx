/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { useState } from 'react';
import { undo } from '@codemirror/commands';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import { highlightTree, tags as t } from '@lezer/highlight';
import { act, fireEvent, render, screen } from '@testing-library/react';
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
