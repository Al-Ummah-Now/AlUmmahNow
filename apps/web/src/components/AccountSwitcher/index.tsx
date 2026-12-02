/**
 * Account Switcher Component
 *
 * Displays current user account and allows switching between
 * multiple logged-in accounts or adding new ones.
 */

'use client';

import { useState } from 'react';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { useLanguage } from '@/hooks/useLanguage';
import { Plus, Check, LogOut, ChevronDown } from 'lucide-react';
import { avatarInitial } from '@/lib/avatar-initial';

export function AccountSwitcher() {
  const { t } = useLanguage();

  const {
    user,
    accounts,
    loading,
    error,
    addAccount,
    switchAccount,
    removeAccount,
    logout,
    logoutAll,
  } = useMultiAccount();

  const [isOpen, setIsOpen] = useState(false);

  if (loading) {
    return (
      <div className="h-10 w-10 animate-pulse rounded-full bg-gray-200 dark:bg-gray-700" />
    );
  }

  if (!user) {
    return null;
  }

  return (
    <div className="relative">
      {/* Trigger Button */}
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="flex items-center gap-2 rounded-lg p-2 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
        aria-label="Account menu"
        aria-expanded={isOpen}
        aria-haspopup="menu"
      >
        <div className="h-8 w-8 rounded-full bg-blue-500 flex items-center justify-center text-white text-sm font-semibold">
          {avatarInitial(user.displayName, user.email)}
        </div>
        <div className="hidden md:block text-left">
          <div className="text-sm font-medium text-gray-900 dark:text-gray-100">
            {user.displayName}
          </div>
          <div className="text-xs text-gray-500 dark:text-gray-400">
            {user.email}
          </div>
        </div>
        <ChevronDown className="h-4 w-4 text-gray-500" />
      </button>

      {/* Dropdown Menu */}
      {isOpen && (
        <>
          {/* Backdrop */}
          <div
            className="fixed inset-0 z-40"
            onClick={() => setIsOpen(false)}
            aria-hidden="true"
          />

          {/* Menu */}
          <div
            data-popover=""
            className="absolute right-0 mt-2 w-80 rounded-lg bg-white dark:bg-gray-900 shadow-lg border border-gray-200 dark:border-gray-700 z-50"
            role="menu"
            aria-orientation="vertical"
          >
            {/* Account List */}
            <div className="p-2">
              <div className="text-xs font-semibold text-gray-500 dark:text-gray-400 px-3 py-2">
                {t.header.switchAccount.toUpperCase()} ({accounts.length})
              </div>

              {accounts.map((account) => (
                <div
                  key={account.userId}
                  className="group relative rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                >
                  <button
                    onClick={() => {
                      if (!account.isActive) {
                        switchAccount(account.userId);
                        setIsOpen(false);
                      }
                    }}
                    className="flex items-center gap-3 w-full px-3 py-2 text-left"
                    role="menuitem"
                    disabled={account.isActive}
                  >
                    <div className="h-10 w-10 rounded-full bg-blue-500 flex items-center justify-center text-white text-sm font-semibold flex-shrink-0">
                      {avatarInitial(account.displayName, account.email)}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                        {account.displayName}
                      </div>
                      <div className="text-xs text-gray-500 dark:text-gray-400 truncate">
                        {account.email}
                      </div>
                    </div>
                    {account.isActive && (
                      <Check className="h-4 w-4 text-green-600 dark:text-green-400" />
                    )}
                  </button>

                  {/* Remove Account Button (shown on hover, not for active account) */}
                  {!account.isActive && accounts.length > 1 && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        removeAccount(account.userId);
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-1 opacity-0 group-hover:opacity-100 transition-opacity"
                      aria-label="Remove account"
                    >
                      <LogOut className="h-4 w-4 text-red-600 dark:text-red-400" />
                    </button>
                  )}
                </div>
              ))}
            </div>

            <div className="border-t border-gray-200 dark:border-gray-700" />

            {/* Actions */}
            <div className="p-2">
              {/* Add Account */}
              <button
                onClick={() => {
                  addAccount();
                  setIsOpen(false);
                }}
                className="flex items-center gap-3 w-full px-3 py-2 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors text-left"
                role="menuitem"
              >
                <div className="h-10 w-10 rounded-full border-2 border-dashed border-gray-300 dark:border-gray-600 flex items-center justify-center">
                  <Plus className="h-5 w-5 text-gray-500 dark:text-gray-400" />
                </div>
                <span className="text-sm font-medium text-gray-900 dark:text-gray-100">
                  {t.header.addAccount}
                </span>
              </button>

              {/* Logout Current */}
              <button
                onClick={async () => {
                  if ((await logout()) !== false) setIsOpen(false);
                }}
                className="flex items-center gap-3 w-full px-3 py-2 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors text-left"
                role="menuitem"
              >
                <div className="h-10 w-10 flex items-center justify-center">
                  <LogOut className="h-5 w-5 text-gray-500 dark:text-gray-400" />
                </div>
                <span className="text-sm font-medium text-gray-900 dark:text-gray-100">
                  {t.header.logout} {user.displayName}
                </span>
              </button>

              {/* Logout All (if multiple accounts) */}
              {accounts.length > 1 && (
                <button
                  onClick={async () => {
                    if ((await logoutAll(true)) !== false) setIsOpen(false);
                  }}
                  className="flex items-center gap-3 w-full px-3 py-2 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors text-left"
                  role="menuitem"
                >
                  <div className="h-10 w-10 flex items-center justify-center">
                    <LogOut className="h-5 w-5 text-red-600 dark:text-red-400" />
                  </div>
                  <span className="text-sm font-medium text-red-600 dark:text-red-400">
                    {t.header.logoutAll}
                  </span>
                </button>
              )}
            </div>

            {/* Error Message */}
            {error && (
              <>
                <div className="border-t border-[var(--fanous-color-divider)]" />
                <div
                  role="alert"
                  className="p-3 bg-[color-mix(in_srgb,var(--fanous-color-error-fill)_12%,var(--fanous-color-surface))]"
                >
                  <p className="text-xs text-[var(--fanous-color-error-text)]">{error}</p>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}