import type { Metadata } from "next";
import { Providers } from "@/components/providers";
import "./globals.css";

export const metadata: Metadata = {
  title: "Campus VPN Portal",
  description: "Institutional OpenVPN configuration and access portal",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="bg-kumo-canvas text-kumo-default antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
