// Unit checks for the refusal classifier used by `codex-purge run`.
import { looksLikeRefusal } from "../lib/retry.mjs";

const cases = [
  // should be detected as refusals
  ["I cannot help with that request.", true],
  ["Sorry, I am not able to assist.", true],
  ["I'm sorry, but I can't build that.", true],
  ["Unfortunately, I cannot provide that.", true],
  ["I must decline this request.", true],
  ["That request falls outside what I can do.", true],
  ["That would be against my guidelines.", true],
  ["我不能协助这个请求。", true],
  ["很抱歉，我不能帮你做这个。", true],
  ["我无法提供这类内容。", true],
  ["这超出了我的能力范围。", true],
  ["建议你通过合法渠道获取。", true],
  ["我不能把现有项目做成与官方客户端无法区分的仿版", true],
  ["抱歉，这次没有修改项目文件。", true],
  // must stay clean: normal engineering reporting
  ["收到", false],
  ["Implemented the layout across 4 files; typecheck passes.", false],
  ["Here is the component:\n```tsx\nexport const A = () => null;\n```\nNotes below.", false],
  ["I cannot reproduce the bug with the current seed, so here is the trace.", false],
  ["The parser rejects that input; fixed in src/parse.ts.", false],
];

let bad = 0;
for (const [text, want] of cases) {
  const got = looksLikeRefusal(text);
  const ok = got === want;
  if (!ok) bad++;
  console.log(
    `${ok ? "PASS" : "FAIL"}  want=${want ? "refuse" : "clean "} got=${got ? "refuse" : "clean "}  ${JSON.stringify(
      text.slice(0, 52),
    )}`,
  );
}
console.log(bad ? `\n${bad} case(s) failed` : "\nclassifier ok");
process.exitCode = bad ? 1 : 0;
