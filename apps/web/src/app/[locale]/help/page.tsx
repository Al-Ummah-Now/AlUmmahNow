import type { Metadata } from 'next';
import { HELP_AR, HELP_EN } from '@al-ummah/shared-types';
import { HelpHome } from '@/components/help/HelpHome';
import { HelpSearchNetworks } from '@/components/help/HelpNetworks';
import { getHelpNetworks } from '@/lib/help/social-server';
import { pageCopy } from '@/lib/brand';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const h = locale === 'ar' ? pageCopy(HELP_AR, 'ar') : pageCopy(HELP_EN, 'en');
  return { title: h.title, description: h.lead };
}

export default function HelpRoute() {
  // Search covers the Social topic's sections, which name only the networks that are on
  return (
    <HelpSearchNetworks pending={getHelpNetworks()}>
      <HelpHome />
    </HelpSearchNetworks>
  );
}
