import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "DocuMind AI",
  description: "AI-powered document intelligence and financial verification"
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: "Arial, sans-serif", background: "#f7f8fa", color: "#172033" }}>
        {children}
      </body>
    </html>
  );
}
