/** The JSON report's format. Version 1 repeated each trial's records and findings outside `attempts`. */
export const REPORT_VERSION = 2;
/** The formats that this version of Circuit can read. */
export const REPORT_VERSIONS = [1, REPORT_VERSION] as const;
