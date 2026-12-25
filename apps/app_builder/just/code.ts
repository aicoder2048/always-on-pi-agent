import { createInterface } from "node:readline/promises";
import { hasCode, newSecret, setSecret, stepOf } from "../../../runtime/otp.ts";

// 用法 just app-code。设置手机上装有风险的应用时用的动态验证码。核对过一次才保存，中途退出时原来的照旧。
const secret = newSecret();
console.log(`${hasCode() ? "这会换掉原来的验证码。\n" : ""}在手机的验证器里（苹果「密码」、Google Authenticator 等）手动添加一项：

  名称　青鸟
  密钥　${secret.match(/.{4}/g)!.join(" ")}
  类型　基于时间，6 位，30 秒

密钥只显示这一次，不要发给别人，也不要发到聊天里。`);
const input = createInterface({ input: process.stdin, output: process.stdout });
const code = (await input.question("\n输入验证器现在显示的 6 位数字：")).replace(/\s/g, "");
input.close();
const step = stepOf(secret, code, Date.now());
if (step === undefined) {
  console.error("数字不对，没有保存。请删掉刚加的那一项，再运行一次 just app-code。");
  process.exitCode = 1;
} else {
  setSecret(secret, step);
  console.log("设好了，马上能用，不用重启青鸟。");
}
