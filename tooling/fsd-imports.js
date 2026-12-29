import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../apps/web/src/', import.meta.url));
const layers = ['shared', 'entities', 'features', 'widgets', 'pages', 'app'];

// 별칭과 상대 경로를 같은 기준으로 검사해 내부 구현을 우회 참조하지 않게 합니다.
export const fsdImports = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      boundary: 'FSD에서는 더 낮은 계층의 공개 진입점으로 참조하세요.',
    },
  },
  create(context) {
    const source = path.relative(root, context.filename).split(path.sep);
    function check(node) {
      const spec = node.source?.value;
      if (typeof spec !== 'string' || !(spec.startsWith('@/') || spec.startsWith('.'))) return;
      const target = spec.startsWith('@/')
        ? spec.slice(2)
        : path.relative(root, path.resolve(path.dirname(context.filename), spec));
      const [layer, slice, ...internal] = target.split(path.sep);
      if (source[0] === layer && (layer === 'app' || source[1] === slice)) return;
      if (
        layers.includes(layer) &&
        layers.indexOf(layer) < layers.indexOf(source[0]) &&
        spec.startsWith('@/') &&
        slice &&
        !internal.length
      )
        return;
      context.report({ node, messageId: 'boundary' });
    }
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
    };
  },
};
