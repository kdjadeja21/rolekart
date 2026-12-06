import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { formatOvernightSchedule } from "../src/lib/labels.ts";
import { profileWriteBody } from "../src/lib/profile-form.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("profileWriteBody", () => {
  const fields = {
    name: "Priya",
    person_email: "priya@example.com",
    role_types: ["full_time"],
    locations: "Ahmedabad, Remote",
    experience_level: "junior",
    skills: "Python, Pandas",
    linkedin_url: "https://linkedin.com/in/priya",
    github_url: "",
    portfolio_url: "",
    x_handle: "",
    about: "Data",
    is_active: true,
  };

  it("omits run_days and results_ready_by so edits cannot overwrite the product schedule", () => {
    const body = profileWriteBody(fields);
    expect(body).not.toHaveProperty("run_days");
    expect(body).not.toHaveProperty("results_ready_by");
    expect(body).toMatchObject({
      name: "Priya",
      person_email: "priya@example.com",
      role_types: ["full_time"],
      locations: ["Ahmedabad", "Remote"],
      skills: ["Python", "Pandas"],
      experience_level: "junior",
      is_active: true,
    });
  });

  it("still includes the fields a save needs", () => {
    const keys = Object.keys(profileWriteBody(fields)).sort();
    expect(keys).toEqual([
      "about",
      "experience_level",
      "github_url",
      "is_active",
      "linkedin_url",
      "locations",
      "name",
      "person_email",
      "portfolio_url",
      "role_types",
      "skills",
      "x_handle",
    ]);
  });
});

describe("formatOvernightSchedule", () => {
  it("renders the default product schedule as read-only text", () => {
    expect(formatOvernightSchedule([1, 3, 5], "07:00")).toBe(
      "Runs Mon, Wed, Fri overnight; results by 07:00",
    );
  });
});

describe("profile form source", () => {
  const src = readFileSync(join(root, "src/client/ProfileForm.tsx"), "utf8");

  it("does not render run-day checkboxes or a results-ready-by time control", () => {
    expect(src).not.toMatch(/Overnight runs on/);
    expect(src).not.toMatch(/type="time"/);
    expect(src).toContain("profileWriteBody");
    const formState = src.slice(src.indexOf("useState({"), src.indexOf("const [busy"));
    expect(formState).not.toMatch(/run_days/);
    expect(formState).not.toMatch(/results_ready_by/);
  });
});
