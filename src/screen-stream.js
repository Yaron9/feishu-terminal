import { clean } from './render.js';
import { normalizeInput } from './input-echo.js';

// Only an echoed prompt that newly appeared after the input is a safe screen
// anchor. If it wraps, scrolls away or cannot be identified, wait for the
// transcript instead of guessing and accidentally showing a previous turn.
function anchors(screen, prefix) {
  if (!prefix) return [];
  const found=[];
  for (const [i,line] of clean(screen).split('\n').entries()) {
    const match=/^\s*[❯›]\s+(.+)$/.exec(line);
    if (match && normalizeInput(match[1]).startsWith(prefix)) found.push(i);
  }
  return found;
}
export function screenPromptCount(screen, prefix) { return anchors(screen, prefix).length; }
export function claudeScreenOutput(screen, prefix, beforeCount) {
  const lines=clean(screen).split('\n'), matches=anchors(screen,prefix);
  if (!Number.isInteger(beforeCount) || matches.length <= beforeCount) return null;
  const after=lines.slice(matches.at(-1)+1);
  const start=after.findIndex(line=>/^\s*[●⏺]\s/.test(line));
  if(start<0) return null;
  const result=[];
  for(const line of after.slice(start)) {
    if(/^\s*(?:[❯›](?:\s|$)|[✻✽✶✳✢]\s|[─━═]{3,}|⏵⏵\s)/.test(line)) break;
    result.push(result.length===0?line.replace(/^\s*[●⏺]\s?/, ''):line);
  }
  while(result.length && !result.at(-1).trim()) result.pop();
  const text=result.join('\n');
  return text.trim()?text:null;
}
