import Mention, { type MentionNodeAttrs } from '@tiptap/extension-mention';
import { ReactRenderer } from '@tiptap/react';
import { Plugin } from '@tiptap/pm/state';
import tippy, { type Instance as TippyInstance } from 'tippy.js';
import { mentionHref, type MentionLinkOpts } from './mention-href';
import { queryMentions, type MentionSuggestionItem } from './mention-search';
import { MentionList, type MentionListHandle } from './mention-list';

/**
 * Internal-link mention extension: typing `@` opens a suggestion list
 * that queries `GET /search/mentions?q=…&companyId=…` and resolves to a
 * tagged span carrying `kind`, `id`, and `href`. The rendered node is a
 * clickable pill that routes into the admin or portal article/asset view
 * depending on where it lives.
 */

export function buildMentionExtension(opts: {
  companyId: string;
} & MentionLinkOpts) {
  return Mention.configure({
    HTMLAttributes: {
      class: 'sd-mention',
    },
    renderHTML({ options, node }) {
      const attrs = node.attrs as {
        id: string;
        label: string;
        kind: 'asset' | 'article' | 'password';
        companyId: string;
        slug?: string | null;
      };
      const href = mentionHref(attrs, opts);
      const prefix =
        attrs.kind === 'asset' ? '▥' : attrs.kind === 'password' ? '🔒' : '¶';
      return [
        'a',
        {
          ...options.HTMLAttributes,
          href,
          'data-kind': attrs.kind,
          'data-id': attrs.id,
          'data-company-id': attrs.companyId,
          ...(attrs.slug ? { 'data-slug': attrs.slug } : {}),
        },
        `${prefix} ${attrs.label}`,
      ];
    },
    renderText({ node }) {
      const attrs = node.attrs as { label: string; kind: string };
      return `@${attrs.kind}:${attrs.label}`;
    },
    suggestion: {
      char: '@',
      allowSpaces: false,
      items: async ({ query }) => (await queryMentions(query, opts.companyId)) ?? [],
      render: () => {
        let component: ReactRenderer<MentionListHandle, {
          items: MentionSuggestionItem[];
          command: (item: MentionSuggestionItem) => void;
        }> | null = null;
        let popup: TippyInstance[] | null = null;

        const toAttrs = (item: MentionSuggestionItem) =>
          ({
            id: item.id,
            label: item.title,
            kind: item.kind,
            companyId: item.companyId,
            slug: item.slug ?? null,
          }) as unknown as MentionNodeAttrs;

        return {
          onStart: (props) => {
            component = new ReactRenderer(MentionList, {
              props: {
                items: props.items as MentionSuggestionItem[],
                command: (item: MentionSuggestionItem) =>
                  props.command(toAttrs(item)),
              },
              editor: props.editor,
            });
            const rect = props.clientRect?.();
            if (!rect) return;
            popup = tippy('body', {
              getReferenceClientRect: () => rect,
              appendTo: () => document.body,
              content: component.element,
              showOnCreate: true,
              interactive: true,
              trigger: 'manual',
              placement: 'bottom-start',
            });
          },
          onUpdate: (props) => {
            component?.updateProps({
              items: props.items as MentionSuggestionItem[],
              command: (item: MentionSuggestionItem) =>
                props.command(toAttrs(item)),
            });
            const rect = props.clientRect?.();
            if (rect && popup?.[0]) {
              popup[0].setProps({ getReferenceClientRect: () => rect });
            }
          },
          onKeyDown: (props) => {
            if (props.event.key === 'Escape') {
              popup?.[0]?.hide();
              return true;
            }
            return component?.ref?.onKeyDown(props.event) ?? false;
          },
          onExit: () => {
            popup?.[0]?.destroy();
            component?.destroy();
            popup = null;
            component = null;
          },
        };
      },
    },
  }).extend({
    addAttributes() {
      const parent = this.parent?.() ?? {};
      return {
        ...parent,
        kind: {
          default: 'article',
          parseHTML: (el) => el.getAttribute('data-kind'),
          renderHTML: (attrs) => ({ 'data-kind': attrs.kind }),
        },
        companyId: {
          default: '',
          parseHTML: (el) => el.getAttribute('data-company-id'),
          renderHTML: (attrs) => ({ 'data-company-id': attrs.companyId }),
        },
        slug: {
          default: null,
          parseHTML: (el) => el.getAttribute('data-slug'),
          renderHTML: (attrs) =>
            attrs.slug ? { 'data-slug': attrs.slug as string } : {},
        },
      };
    },
    addProseMirrorPlugins() {
      const parentPlugins = this.parent?.() ?? [];
      return [
        ...parentPlugins,
        new Plugin({
          props: {
            handleClick(_view, _pos, event) {
              if (!(event.metaKey || event.ctrlKey)) return false;
              const target = event.target as HTMLElement | null;
              const anchor = target?.closest?.('a.sd-mention') as
                | HTMLAnchorElement
                | null;
              if (!anchor) return false;
              const href = anchor.getAttribute('href');
              if (!href || href === '#') return false;
              event.preventDefault();
              window.location.assign(href);
              return true;
            },
          },
        }),
      ];
    },
  });
}
