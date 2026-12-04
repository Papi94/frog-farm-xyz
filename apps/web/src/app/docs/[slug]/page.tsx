import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getLiveDocSlugs, loadDocChapter } from "@/docs/content";
import { DocsChapterView } from "@/docs/DocsChapterView";
import { DocsShell } from "@/docs/DocsShell";

export function generateStaticParams(): { slug: string }[] {
  return getLiveDocSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const chapter = loadDocChapter(slug);
  if (!chapter) {
    return { title: "Field Guide · Frog Farm" };
  }
  return {
    title: `${chapter.title} · Field Guide · Frog Farm`,
    description: chapter.summary,
  };
}

export default async function DocsChapterPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const chapter = loadDocChapter(slug);
  if (!chapter) {
    notFound();
  }

  return (
    <DocsShell currentSlug={chapter.slug} currentTitle={chapter.title}>
      <DocsChapterView chapter={chapter} />
    </DocsShell>
  );
}
