import { Editor } from '@tiptap/react';
import { getArticleBodyExtensions } from './article-tiptap-extensions';

it('splits and wraps an empty paragraph in the rich-text editor', () => {
  const editor = new Editor({
    element: null,
    extensions: getArticleBodyExtensions(),
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  });

  try {
    expect(editor.commands.splitBlock()).toBe(true);
    expect(editor.commands.toggleBlockquote()).toBe(true);
    expect(editor.state.doc.toString()).toBe(
      'doc(paragraph, blockquote(paragraph))',
    );
  } finally {
    editor.destroy();
  }
});
