import "./globals.css";

export const metadata = {
  title: "ToolForge MCP Agent — tool-calling agent for e-commerce ops",
  description:
    "MCP-style tool registry, agent planner, human approval gate before money actions, role refund limits, prompt-injection guard and full audit log. Local mock tools.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
