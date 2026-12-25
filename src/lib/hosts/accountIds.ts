/**
 * One person's accounts, for the ban check: any number of each, or none.
 * In a file of its own, so that the host sign-in rules (which check-in
 * imports) need not import the ban code to name it.
 */
export interface AccountIds {
  meetupIds: string[];
  discordIds: string[];
}
