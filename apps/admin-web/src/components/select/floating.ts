import { createContext } from 'react';

/** True inside a dialog that scrolls (EditorDialog): a Select's list then floats over it instead of being cut off. */
export const FloatingListsContext = createContext(false);
