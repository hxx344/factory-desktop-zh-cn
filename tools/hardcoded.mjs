import { sha256 } from './asar.mjs';

function callFor(entry) {
  return entry.runtime === 'main' ? '__factoryZhNative' : '__factoryZhUi';
}

export function hardcodedExpression(entry) {
  if (entry.lookup === 'badge') {
    if (!['name', 'description', 'quip'].includes(entry.field)) throw new Error('Invalid badge display field');
    return `__factoryZhBadge(${JSON.stringify(entry.field)},${entry.raw})`;
  }
  if (entry.lookup === 'source') return `__factoryZhSource(${entry.raw})`;
  if (entry.lookup === 'emoji') {
    return `(v=>{const key="emoji: "+v,label=__factoryZhSource(key);return label===key?v:label})(${entry.raw})`;
  }
  if (entry.runtime === 'early') {
    if (!/^[A-Za-z_$][\w$]*$/.test(entry.electron ?? '') || typeof entry.translation !== 'string') throw new Error('Invalid early-startup localization entry');
    return `(()=>{try{const l=${entry.electron}.app.getPreferredSystemLanguages()[0];if(/^zh(?:-|$)/i.test(l))return ${JSON.stringify(entry.translation)}}catch{}return ${entry.raw}})()`;
  }
  const call = callFor(entry);
  const key = JSON.stringify(entry.id);
  if (entry.matchSource !== undefined) {
    return `(v=>v===${JSON.stringify(entry.matchSource)}?${call}(${key},v):v)(${entry.raw})`;
  }
  if (entry.expressions?.length) {
    const values = entry.expressions.map((_, index) => `expression${index}:v[${index}]`).join(',');
    const fallback = entry.quasis.map((part, index) => JSON.stringify(part) + (index < entry.expressions.length ? `+String(v[${index}])+` : '')).join('');
    return `(v=>${call}(${key},${fallback},{${values}}))([${entry.expressions.join(',')}])`;
  }
  return `${call}(${key},${entry.raw})`;
}

export function applyHardcoded(source, file, manifest) {
  const entries = manifest?.entries.filter(entry => entry.file === file) ?? [];
  if (!entries.length) return source;
  const hook = manifest.useTranslation ?? 'le';
  if (!/^[A-Za-z_$][\w$]*$/.test(hook)) throw new Error('本地化订阅函数不匹配');
  if (sha256(Buffer.from(source)) !== manifest.files[file]) throw new Error(`硬编码资源指纹不匹配：${file}`);
  const changes = entries.map(entry => {
    if (source.slice(entry.start, entry.end) !== entry.raw) throw new Error(`硬编码位置不匹配：${file}:${entry.start}`);
    const expression = hardcodedExpression(entry);
    if (entry.property !== undefined) {
      if (entry.propertyStart > entry.start || entry.propertyEnd < entry.end) throw new Error('Invalid property bounds');
      const key = JSON.stringify(entry.property);
      return { start: entry.propertyStart, end: entry.propertyEnd, text: `get [${key}](){return ${expression}},set [${key}](v){Object.defineProperty(this,${key},{value:v,writable:true,enumerable:true,configurable:true})}` };
    }
    return { start: entry.start, end: entry.end, text: expression };
  });
  for (const owner of manifest?.memoOwners?.filter(owner => owner.file === file) ?? []) {
    if (source.slice(owner.sizeStart, owner.sizeEnd) !== String(owner.size) || !/^[A-Za-z_$][\w$]*$/.test(owner.cacheName) || !Number.isSafeInteger(owner.size)) throw new Error('本地化组件缓存结构不匹配');
    changes.push(
      { start: owner.bodyStart, end: owner.bodyStart, text: `const __factoryZhLanguageT=${hook}("hardcoded").t;` },
      { start: owner.sizeStart, end: owner.sizeEnd, text: String(owner.size + 1) },
      { start: owner.declarationEnd, end: owner.declarationEnd, text: `if(${owner.cacheName}[${owner.size}]!==__factoryZhLanguageT){${owner.cacheName}.fill(Symbol.for("react.memo_cache_sentinel"));${owner.cacheName}[${owner.size}]=__factoryZhLanguageT;}` },
    );
  }
  for (const component of manifest?.languageSubscribers?.filter(component => component.file === file) ?? []) {
    if (source[component.bodyStart - 1] !== '{') throw new Error('本地化组件入口不匹配');
    changes.push({ start: component.bodyStart, end: component.bodyStart, text: `${hook}("hardcoded");` });
  }
  // Every offset is in the original JS (UTF-16). Keep the historical ordering
  // for insertions at equal offsets without copying the whole bundle per edit.
  changes.sort((a, b) => b.start - a.start);
  const pieces = [];
  let previous = source.length;
  for (const change of changes) {
    if (!Number.isSafeInteger(change.start) || !Number.isSafeInteger(change.end)
      || change.start < 0 || change.end < change.start) throw new Error(`无效的硬编码位置：${file}`);
    if (change.end > previous) throw new Error(`硬编码位置重叠：${file}:${change.start}`);
    pieces.push(source.slice(change.end, previous), change.text);
    previous = change.start;
  }
  pieces.push(source.slice(0, previous));
  return pieces.reverse().join('');
}

export const rendererHelper = 'function __factoryZhUi(id,fallback,values={}){try{return eon().t("hardcoded:"+id,{defaultValue:fallback,...values})}catch{return fallback}}';
export const mainHelper = 'function __factoryZhNative(id,fallback,values={}){try{return ne("hardcoded."+id,{defaultValue:fallback,...values})}catch{return fallback}}';

export function localizedHelper(source, original, binding) {
  if (!/^[A-Za-z_$][\w$]*$/.test(binding)) throw new Error('本地化翻译函数不匹配');
  return source.replace(`${original}(`, `${binding}(`);
}

export function badgeHelper(mapping) {
  return `var __factoryZhBadgeIds=${JSON.stringify(mapping ?? {})};function __factoryZhBadge(field,value){if(typeof value!=="string")return value;const id=__factoryZhBadgeIds[field]?.[value];return typeof id==="string"?__factoryZhUi(id,value):value}`;
}

export function sourceHelper(mapping) {
  const templates = [];
  for (const [source, id] of Object.entries(mapping ?? {})) {
    const parts = source.split(/(\{\{expression\d+\}\})/g);
    if (parts.length === 1) continue;
    if (!parts[0] || !parts.at(-1)) throw new Error('显示模板必须有固定前缀和后缀');
    const keys = [];
    const pattern = parts.map((part, index) => {
      if (index % 2) { keys.push(part.slice(2, -2)); return '([\\s\\S]*?)'; }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('');
    templates.push([id, `^${pattern}$`, keys]);
  }
  // Renderer tool labels can be read during module initialization, before the lookup tables are assigned.
  if (templates.length) return `var __factoryZhSourceIds=${JSON.stringify(mapping ?? {})},__factoryZhSourceTemplates=${JSON.stringify(templates)}.map(([id,pattern,keys])=>[id,new RegExp(pattern),keys]);function __factoryZhSource(value){if(typeof value!=="string"||!__factoryZhSourceIds)return value;const id=__factoryZhSourceIds[value];if(typeof id==="string")return __factoryZhUi(id,value);for(const[id,pattern,keys]of __factoryZhSourceTemplates){const match=pattern.exec(value);if(match&&match[0]===value){const values={};for(let i=0;i<keys.length;i++)values[keys[i]]=match[i+1];return __factoryZhUi(id,value,values)}}return value}`;
  return `var __factoryZhSourceIds=${JSON.stringify(mapping ?? {})};function __factoryZhSource(value){if(typeof value!=="string"||!__factoryZhSourceIds)return value;const id=__factoryZhSourceIds[value];return typeof id==="string"?__factoryZhUi(id,value):value}`;
}
