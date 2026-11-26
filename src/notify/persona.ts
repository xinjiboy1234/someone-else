import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml } from '../util/yaml.ts';
import { isRecord } from '../util/misc.ts';

export interface GlossaryTerm {
  spoken: string;
  internal: string;
}

export interface DisclosureEntry {
  disclosed: boolean;
  method: string;
  date: string;
}

export interface Persona {
  style: string;
  samples: Record<string, string[]>;
  glossary: GlossaryTerm[];
  disclosure: Record<string, DisclosureEntry>;
}

export function loadPersona(personaDir: string): Persona {
  const stylePath = join(personaDir, 'style.md');
  const style = existsSync(stylePath) ? readFileSync(stylePath, 'utf8') : '';
  const samples: Record<string, string[]> = {};
  const samplesDir = join(personaDir, 'samples');
  if (existsSync(samplesDir)) {
    for (const name of readdirSync(samplesDir).filter((file) => file.endsWith('.md')).sort()) {
      const scene = name.replace(/\.md$/, '');
      samples[scene] = readFileSync(join(samplesDir, name), 'utf8')
        .split(/^##\s+/m)
        .slice(1)
        .map((block) => block.trim())
        .filter((block) => block !== '');
    }
  }
  const glossary = loadGlossary(join(personaDir, 'glossary.yaml'));
  const disclosure = loadDisclosure(join(personaDir, 'disclosure.yaml'));
  return { style, samples, glossary, disclosure };
}

export function isChannelDisclosed(persona: Persona, channel: string): boolean {
  return persona.disclosure[channel]?.disclosed === true;
}

/** 把内部叫法换成对外的说法。只替换词，不动地址、分支名、数字。 */
export function applyGlossary(text: string, persona: Persona): string {
  let output = text;
  for (const term of persona.glossary) {
    if (term.internal.trim() === '' || term.spoken.trim() === '') continue;
    output = output.split(term.internal).join(term.spoken);
  }
  return output;
}

export function samplesFor(persona: Persona, scene: string, limit = 3): string[] {
  const direct = persona.samples[scene] ?? [];
  if (direct.length >= limit) return direct.slice(0, limit);
  const others = Object.values(persona.samples).flat();
  return [...direct, ...others].slice(0, limit);
}

function loadGlossary(path: string): GlossaryTerm[] {
  if (!existsSync(path)) return [];
  const parsed = parseYaml(readFileSync(path, 'utf8'), 'persona/glossary.yaml');
  if (!isRecord(parsed) || !Array.isArray(parsed['terms'])) return [];
  return parsed['terms'].flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const spoken = entry['spoken'];
    const internal = entry['internal'];
    if (typeof spoken !== 'string' || typeof internal !== 'string') return [];
    return [{ spoken, internal }];
  });
}

function loadDisclosure(path: string): Record<string, DisclosureEntry> {
  if (!existsSync(path)) return {};
  const parsed = parseYaml(readFileSync(path, 'utf8'), 'persona/disclosure.yaml');
  if (!isRecord(parsed) || !isRecord(parsed['channels'])) return {};
  const output: Record<string, DisclosureEntry> = {};
  for (const [channel, value] of Object.entries(parsed['channels'])) {
    if (!isRecord(value)) continue;
    output[channel] = {
      disclosed: value['disclosed'] === true,
      method: typeof value['method'] === 'string' ? value['method'] : '',
      date: typeof value['date'] === 'string' ? value['date'] : '',
    };
  }
  return output;
}
