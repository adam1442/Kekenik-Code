import type * as Monaco from 'monaco-editor';
import { runInScope } from '@/core/registrationScope';
import { enableColorDecorators } from '@/features/editor/colorDecorators';
import { registerSettings } from '@/features/settings/registry';
import { parseXaml } from '@/features/xaml/parser/parse';
import { getRuntime } from '@/features/xaml/project/runtime/service';
import { fromMonacoColor, toMonacoColor } from '@/features/xaml/x3/colors/model';
import { fromFileUri } from '@/platform/path';
import type { PluginContext } from '@/plugins/api/types';
import { whenMonaco } from '@/plugins/app/monacoBridge';
import { findCsColors } from './csharp';
import type { Hit } from './hit';
import { COLOR_SETTINGS, colorsEnabled, csharpColorsEnabled } from './settings';
import { findXamlColorHits, resourceLookup } from './xaml';

const MAX_CHARS = 400_000;

function scan(model: Monaco.editor.ITextModel): Hit[] {
  const text = model.getValue();
  if (text.length > MAX_CHARS) return [];
  const path = fromFileUri(model.uri.toString());
  const project = getRuntime()?.projectFor(path);
  if (model.getLanguageId() === 'csharp') {
    return csharpColorsEnabled() ? findCsColors(text, resourceLookup(project, path)) : [];
  }
  return colorsEnabled() ? findXamlColorHits(parseXaml(text, model.getVersionId()), path, project) : [];
}

export function activateInApp(ctx: PluginContext): void {
  runInScope(ctx.subscriptions, () => registerSettings(COLOR_SETTINGS));
  ctx.subscriptions.add(enableColorDecorators());
  ctx.subscriptions.add(
    whenMonaco((m) => {
      const rangeOf = (model: Monaco.editor.ITextModel, h: Hit): Monaco.Range => {
        const a = model.getPositionAt(h.start);
        const b = model.getPositionAt(h.end);
        return new m.Range(a.lineNumber, a.column, b.lineNumber, b.column);
      };
      const provider: Monaco.languages.DocumentColorProvider = {
        provideDocumentColors: (model) => scan(model).map((h) => ({ range: rangeOf(model, h), color: toMonacoColor(h.rgba) })),
        provideColorPresentations(model, info) {
          const start = model.getOffsetAt({ lineNumber: info.range.startLineNumber, column: info.range.startColumn });
          const end = model.getOffsetAt({ lineNumber: info.range.endLineNumber, column: info.range.endColumn });
          const hits = scan(model);
          // After a rewrite (e.g. Brushes.Red → new SolidColorBrush(…)) the literal sits inside the old range.
          const hit = hits.find((h) => h.start === start) ?? hits.find((h) => h.start >= start && h.end <= end);
          const same = { range: info.range, text: model.getValueInRange(info.range) };
          if (!hit?.write) return [{ label: `Read-only: ${hit?.note ?? 'no editable color here'}`, textEdit: same }];
          const text = hit.write(fromMonacoColor(info.color));
          const range = rangeOf(model, hit);
          return [{ label: text, textEdit: { range, text } }];
        },
      };
      const regs = ['xaml', 'csharp'].map((lang) => m.languages.registerColorProvider(lang, provider));
      return { dispose: () => regs.forEach((r) => r.dispose()) };
    }),
  );
}
