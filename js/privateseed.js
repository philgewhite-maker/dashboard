// TEMPORARY, stage 1 of moving these details out of the public code (docs/two-stage-changes.md, "When the
// code itself is what has to go"). Copied into data.prefs.privateConfig at load when that is missing; nothing
// else may read it. Stage 2 deletes this file, once the copy is known to be in the saved data.
const PRIVATE_SEED = {
v: 1,
schoolSites: [
{ key: 'charlotte', label: 'British School Zagreb', url: 'https://www.britishschool-zagreb.hr/school-calendar', holidaySource: 'nager:HR', calendarPrefix: 'BHZ',
feesUrl: 'https://www.britishschool-zagreb.hr/fees',
feesGuidance: 'Tuition is quoted per "Years (Grades)" band with MONTHLY and ANNUALLY columns, paid in ten monthly instalments; the enrolment fee table has PRIMARY SCHOOL and HIGH SCHOOL columns -- use the RE-ENROLLMENT (RETURNING PUPILS) row, mapping primary to Years 1-8 and high school to Years 9-13.' },
{ key: 'zara', label: 'UNBC', url: 'https://www.unbc.ca/calendar/undergraduate/semester-dates', holidaySource: 'own-page', calendarPrefix: 'UNBC',
guidance: "UNBC's \"Academic Dates\" table lists, per semester, Orientation Day, First Day of Classes, Fees Due, Add/Drop Date, Withdrawal Date, Last Day of Classes, First Day of Exams, Last Day of Exams. Use \"First Day of Classes\" through \"Last Day of Exams\" as each semester's termRange -- NOT \"Last Day of Classes\": exams are still part of the enrolled period, not free time. Ignore the Orientation/Fees Due/Add-Drop/Withdrawal rows entirely -- they are not start/end boundaries. The May semester's own row in that table (\"2027 May - Full Semester Only\") is a SUMMARY of the separate \"Spring and Summer Intersession Academic Dates\" table further down the page, which splits it into a Spring (May-June) and a Summer (July-August) intersession, each with its own First Day of Classes/Last Day of Exams -- use those two intersession ranges as two separate termRanges, not the single \"Full Semester\" row, since the real gap between them (after Spring's own exams end, before Summer's own classes begin) is itself not-at-school time." },
{ key: 'lewis', label: 'University of Leeds', url: 'https://www.leeds.ac.uk/term-dates', holidaySource: 'govuk:england-and-wales', calendarPrefix: 'Leeds',
guidance: "This page lists both a \"Terms\" section (Autumn/Spring/Summer -- the real student term dates) and a separate \"Semesters\"/\"Examinations\" breakdown of the SAME academic year, from a different angle. Use the \"Terms\" section's three ranges as termRanges. Ignore \"Semesters\" and \"Examinations\" entirely -- they'd double up or mis-split the same dates." },
],
roomRules: [{ owner: 'zara', room: 'double' }, { owner: 'lewis', room: 'ensuite' }],
homeArea: 'London Bridge, SE1 4GT',
};

// Same result on every device and safe to run twice: a saved copy is never touched.
function seedPrivateConfig(doc) {
if (!doc.prefs || doc.prefs.privateConfig) return false;
doc.prefs.privateConfig = structuredClone(PRIVATE_SEED);
return true;
}

export { seedPrivateConfig };
