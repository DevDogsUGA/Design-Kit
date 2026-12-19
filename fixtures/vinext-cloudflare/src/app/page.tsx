import Link from "next/link";

export default function Home() {
  return (
    <main className="p-8">
      <h1 className="text-2xl font-semibold">vinext-cloudflare fixture</h1>
      <p className="text-muted-foreground">
        A page with no base components. <Link href="/">Home</Link>
      </p>
    </main>
  );
}
