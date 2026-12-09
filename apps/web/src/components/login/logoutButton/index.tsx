'use client';

import React, { useState } from "react";
import { logout } from "@/lib/actions";
import { EN_TRANSLATIONS } from "@al-ummah/shared-types";

interface LogoutWrapperProps {
    locale?: string;
}

const LogoutWrapper: React.FC<LogoutWrapperProps> = ({ locale = 'en' }) => {
    const [maintenanceError, setMaintenanceError] = useState<string | null>(null);
    const [pending, setPending] = useState(false);

    const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        setMaintenanceError(null);
        setPending(true);
        try {
            const result = await logout(locale);
            if (result?.maintenance) {
                setMaintenanceError(EN_TRANSLATIONS.errors.signOutMaintenance);
            }
        } finally {
            setPending(false);
        }
    };

    return (
        <form onSubmit={handleSubmit}>
            <button
                type="submit"
                disabled={pending}
                className="bg-blue-500 text-white px-4 py-2 rounded aun-disabled-primary"
            >
                <span>Confirm</span>
            </button>
            {maintenanceError && (
                <p role="alert" className="mt-2 text-sm text-[var(--fanous-color-error-text)]">
                    {maintenanceError}
                </p>
            )}
        </form>
    );
};

export default LogoutWrapper;
