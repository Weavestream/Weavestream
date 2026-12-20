import { renderToString } from 'react-dom/server';
import { MermaidBlock } from './mermaid-block';

it('prerenders the diagram container without a browser or a palette', () => {
  const html = renderToString(<MermaidBlock source="flowchart TD; A-->B" />);

  expect(html).toContain('data-state="loading"');
  expect(html).toContain('aria-busy="true"');
  expect(html).not.toContain('<svg');
});
