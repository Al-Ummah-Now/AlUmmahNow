import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { HELP_AR, HELP_EN, joinMeta } from '@al-ummah/shared-types';
import { HelpTopicPage } from '@/components/help/HelpTopicPage';
import { HelpNetworkContent } from '@/components/help/HelpNetworkContent';
import { helpTopicExists } from '@/lib/help/features-server';
import { isHelpTopic } from '@/lib/help/content';
import { notFoundMetadata } from '@/lib/seo/not-found-metadata';
import { pageCopy } from '@/lib/brand';

type Params = Promise<{ locale: string; topic: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { locale, topic } = await params;
  if (!isHelpTopic(topic) || !(await helpTopicExists(topic))) return notFoundMetadata();
  const h = locale === 'ar' ? pageCopy(HELP_AR, 'ar') : pageCopy(HELP_EN, 'en');
  return { title: joinMeta(locale, [h.topics[topic].title, h.title]), description: h.topics[topic].summary };
}

export default async function HelpTopicRoute({ params }: { params: Params }) {
  const { topic } = await params;
  if (!isHelpTopic(topic) || !(await helpTopicExists(topic))) notFound();
  // Only the Social topic and the search read the network list
  if (topic !== 'social') return <HelpTopicPage topic={topic} />;
  return (
    <HelpNetworkContent>
      <HelpTopicPage topic={topic} />
    </HelpNetworkContent>
  );
}
