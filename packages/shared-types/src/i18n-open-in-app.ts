/**
 * The "Open in app" bar on the videos site, for Android phones (wiki AUN-APP-UPDATES §14.2). The site cannot tell whether
 * the app is installed, so no text says so.
 */
export interface OpenInAppTranslations {
  /** Under the app's name */
  platform: string;
  open: string;
  /** The close button's name */
  hide: string;
  /** The bar's name for screen readers, `{app}` is the app's */
  label: string;
  /** After a press that led nowhere, with the store link after it */
  missed: string;
  store: string;
}

export const OPEN_IN_APP_EN: OpenInAppTranslations = {
  platform: 'Android app',
  open: 'Open in app',
  hide: 'Hide this',
  label: '{app}: Android app',
  missed: 'Didn’t open?',
  store: 'Get it on Google Play',
};

export const OPEN_IN_APP_AR: OpenInAppTranslations = {
  platform: 'تطبيق أندرويد',
  open: 'افتح في التطبيق',
  hide: 'إخفاء',
  label: '{app}: تطبيق أندرويد',
  missed: 'لم يُفتح؟',
  store: 'احصل عليه من Google Play',
};
