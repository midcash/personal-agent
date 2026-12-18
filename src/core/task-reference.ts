const segmenter = new Intl.Segmenter('zh', {granularity:'word'});
const aliases = [
  ['联调'], ['脚本','讲稿'], ['模拟面试','线下面试','面试'], ['阅读'], ['录制'], ['术语表','术语'], ['笔记'],
  ['演练'], ['学习'], ['动车'], ['高铁'], ['列车'], ['散步'], ['步行'], ['火车'], ['通勤'],
];

/** Candidate names only. The caller must check uniqueness among the relevant tasks or events. */
export function shortNames(title:string): Set<string> {
  const normalized = title.toLowerCase();
  const full = normalized.replace(/\s+/g,'');
  const words = new Set<string>();
  if (full) words.add(full);
  for (const {index,segment,isWordLike} of segmenter.segment(normalized)) {
    if (isWordLike && segment.length >= 2 && !/^\d+$/.test(segment)) {
      words.add(segment);
      // “MCP 协议” and “MCP” can both refer to “研究 MCP 协议”.
      words.add(normalized.slice(index).replace(/\s+/g,''));
    }
  }
  // Keep domain terms that split into individual characters, and established synonyms.
  for (const group of aliases) {
    if (group.some(word => full.includes(word))) for (const word of group) words.add(word);
  }
  return words;
}
