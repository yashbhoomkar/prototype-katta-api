// Shared by the model files. Kept separate so the models don't depend on each other's top level.

// Slugs appear in URLs: lowercase letters and digits, single hyphens between words.
export const SLUG_PATTERN = '^[a-z0-9]+(-[a-z0-9]+)*$';

// The longest slug the importer accepts and the read API's URL check allows.
export const SLUG_MAX_LENGTH = 100;
