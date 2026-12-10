/** Card and sign help for Age rules, English (`age-rules.*` in lib/help/ids.ts); age-rules.ar.ts has the same keys. */
const ageRules = {
  area: {
    title: 'Age rules',
    intro: 'How old an account must be for each thing. The rules apply while the Age rules switch in Features is on.',
  },
  items: {
    checks: {
      label: 'Before the switch can be turned on',
      tip: 'What must be ready before Age rules can be switched on: dates of birth in accounts, the ages on this page, and account events.',
      body: 'Each line says ready or not ready. The top line says whether the switch is on, ready to turn on, or not ready yet.',
    },
    ages: {
      label: 'Ages',
      tip: 'The minimum age for an account and for each thing that needs a higher age.',
      body: 'We only know which age group an account is in, not the exact age. Saving a change makes a new version of the rules.',
    },
  },
};

export default ageRules;
