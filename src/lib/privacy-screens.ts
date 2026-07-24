import type { Locator, Page } from '@playwright/test'

export interface PrivacyScreen {
  key: 'overview' | 'inventory' | 'ropa' | 'dsar' | 'dpia' | 'settings'
  suffix: string
  title: RegExp
}

export const privacyScreens: readonly PrivacyScreen[] = [
  { key: 'overview', suffix: '', title: /^Privacy Overview$/i },
  { key: 'inventory', suffix: '/inventory', title: /^Privacy Inventory$/i },
  { key: 'ropa', suffix: '/ropa', title: /^Records of Processing Activities$/i },
  { key: 'dsar', suffix: '/dsar', title: /^Data Subject Access Requests$/i },
  { key: 'dpia', suffix: '/dpia', title: /^Data Protection Impact Assessments$/i },
  { key: 'settings', suffix: '/settings', title: /^Privacy Settings$/i },
]

export function privacyScreenTitle(page: Page, title: RegExp): Locator {
  return page.getByRole('heading', { name: title }).or(page.getByText(title)).first()
}
