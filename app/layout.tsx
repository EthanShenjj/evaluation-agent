import "./style.css";
import "./workbuddy.css";
import "./trajectory.css";
export const metadata = {
  title: "EvalKit · Agent 评测平台",
  description: "Agent 评测与 LLM Judge、轨迹分析和版本对比",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
