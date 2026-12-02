import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "IDCBank-Integration Portal",
  description: "IDCBank-Integration Portal",
  icons: {
    icon: [{ url: "/infratel.png", type: "image/png" }],
    shortcut: [{ url: "/infratel.png", type: "image/png" }],
    apple: [{ url: "/infratel.png", type: "image/png" }],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className="h-full antialiased"
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
