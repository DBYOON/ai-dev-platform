import { createElement, type ReactNode } from 'react';
import type { JiraNode } from '@ai/contracts';

// Jira의 중첩 목록만 담은 listItem은 들여쓰기용입니다. 실제 본문 항목에만 마커를 붙입니다.
export function JiraDescription({ node }: { node: JiraNode }): ReactNode {
  const parts = node.content ?? [];
  const children = parts.map((part, i) => <JiraDescription key={i} node={part} />);
  switch (node.type) {
    case 'text': {
      let text: ReactNode = node.text;
      for (const mark of node.marks ?? []) {
        if (mark.type === 'strong') text = <strong>{text}</strong>;
        if (mark.type === 'em') text = <em>{text}</em>;
        if (mark.type === 'code') text = <code>{text}</code>;
        if (mark.type === 'strike') text = <s>{text}</s>;
        if (mark.type === 'underline') text = <u>{text}</u>;
        if (
          mark.type === 'link' &&
          typeof mark.attrs?.href === 'string' &&
          /^(https?:\/\/|mailto:)/i.test(mark.attrs.href)
        )
          text = (
            <a href={mark.attrs.href} target="_blank" rel="noreferrer">
              {text}
            </a>
          );
      }
      return text;
    }
    case 'paragraph':
      return <p>{children.length ? children : <br />}</p>;
    case 'heading':
      return createElement(
        'h' + Math.max(1, Math.min(6, Number(node.attrs?.level) || 1)),
        null,
        children,
      );
    case 'hardBreak':
      return <br />;
    case 'bulletList':
      return <ul>{children}</ul>;
    case 'orderedList':
      return <ol start={Number(node.attrs?.order) || 1}>{children}</ol>;
    case 'listItem':
      return (
        <li
          className={
            parts.length && parts.every((p) => p.type === 'bulletList' || p.type === 'orderedList')
              ? 'nestedOnly'
              : undefined
          }
        >
          {children}
        </li>
      );
    case 'rule':
      return <hr />;
    case 'codeBlock':
      return <pre>{children}</pre>;
    case 'blockquote':
      return <blockquote>{children}</blockquote>;
    case 'table':
      return (
        <table>
          <tbody>{children}</tbody>
        </table>
      );
    case 'tableRow':
      return <tr>{children}</tr>;
    case 'tableCell':
      return <td>{children}</td>;
    case 'tableHeader':
      return <th>{children}</th>;
    default: {
      const label = node.attrs?.text ?? node.attrs?.shortName ?? node.attrs?.url ?? node.attrs?.alt;
      return children.length ? children : typeof label === 'string' ? label : null;
    }
  }
}
