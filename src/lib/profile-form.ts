/** Comma-separated form fields become string arrays for the API. */
const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

/** Fields the add/edit form may collect. Schedule is product-controlled and is not included. */
export type ProfileFormFields = {
  name: string;
  person_email: string;
  role_types: string[];
  locations: string;
  experience_level: string;
  skills: string;
  linkedin_url: string;
  github_url: string;
  portfolio_url: string;
  x_handle: string;
  about: string;
  is_active: boolean;
};

/**
 * JSON body for POST /profiles and PATCH /profiles/{id}.
 * Omits run_days and results_ready_by so the UI cannot overwrite the product schedule.
 * New profiles then pick up the database defaults ({1,3,5} and 07:00).
 */
export function profileWriteBody(f: ProfileFormFields): Record<string, unknown> {
  return {
    name: f.name,
    person_email: f.person_email,
    role_types: f.role_types,
    locations: list(f.locations),
    skills: list(f.skills),
    experience_level: f.experience_level,
    linkedin_url: f.linkedin_url,
    github_url: f.github_url,
    portfolio_url: f.portfolio_url,
    x_handle: f.x_handle,
    about: f.about,
    is_active: f.is_active,
  };
}
