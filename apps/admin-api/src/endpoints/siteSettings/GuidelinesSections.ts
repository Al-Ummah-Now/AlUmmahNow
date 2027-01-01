import { z } from 'zod';
import { COMMUNITY_GUIDELINES_SECTIONS, isSuperAdmin } from '@al-ummah/shared-types';
import { AdminRoute, AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { apiError } from '../../lib/api-error';
import { readHiddenGuidelinesSections, writeGuidelinesSection } from '../../lib/guidelinesSections';
import { logger } from '../../lib/logger';

const Section = z.enum(COMMUNITY_GUIDELINES_SECTIONS);
const json = (schema: z.ZodTypeAny) => ({ 'application/json': { schema } });
const Hidden = z.array(Section).describe('The hidden sections, in page order');

export class GuidelinesSectionsGet extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['Site settings'],
    summary: 'The hidden sections of the community guidelines page',
    description: 'Admins and moderators.',
    responses: {
      '200': { description: 'The hidden sections', content: json(z.object({ success: z.boolean(), result: z.object({ hidden: Hidden, canEdit: z.boolean() }) })) },
    },
  });

  async handle(c: AppContext) {
    return { success: true, result: { hidden: await readHiddenGuidelinesSections(c.env.REPORTS_DB), canEdit: isSuperAdmin(this.getRoles(c)) } };
  }
}

export class GuidelinesSectionsPut extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['Site settings'],
    summary: 'Show or hide one section of the community guidelines page',
    description: 'Super admins only; audited. Applies to both languages; the text is kept.',
    request: { body: { content: json(z.object({ section: Section, hidden: z.boolean() }).strict()) } },
    responses: {
      '200': { description: 'Saved, or nothing to change', content: json(z.object({ success: z.boolean(), changed: z.boolean(), result: z.object({ hidden: Hidden }) })) },
      '400': { description: 'Not a section of the page' },
      '403': { description: 'Super admin role required' },
    },
  });

  async handle(c: AppContext) {
    const actorId = this.getUserId(c);
    if (!isSuperAdmin(this.getRoles(c))) {
      logger.warn('[GuidelinesSections] Only a super admin may change a section', { userId: actorId });
      return apiError(c as never, 403, 'forbidden', { error: 'Super admin role required' });
    }
    const { body } = await this.getValidatedData<typeof this.schema>();
    const { section, hidden } = body as { section: z.infer<typeof Section>; hidden: boolean };
    const changed = await writeGuidelinesSection(c.env.REPORTS_DB, section, hidden, actorId, crypto.randomUUID(), new Date().toISOString());
    if (changed) logger.info('[GuidelinesSections] Section changed', { section, hidden, actorId });
    return { success: true, changed, result: { hidden: await readHiddenGuidelinesSections(c.env.REPORTS_DB) } };
  }
}
