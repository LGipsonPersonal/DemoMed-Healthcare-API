import { NextResponse } from "next/server";

const BASE_URL = "https://assessment.ksensetech.com/api";
const API_KEY = process.env.ASSESSMENT_API_KEY!;

// -----------------------------
// Helpers
// -----------------------------
function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeApiResponse(raw: any) {
  // Format A (normal)
  if (raw.data && raw.pagination) {
    return {
      patients: raw.data,
      hasNext: raw.pagination.hasNext
    };
  }

  // Format B (alternate)
  if (raw.patients && raw.current_page !== undefined) {
    const perPage = raw.per_page ?? raw.patients.length;
    const total = raw.total_records ?? raw.count;
    const current = raw.current_page;

    const totalPages = Math.ceil(total / perPage);

    return {
      patients: raw.patients,
      hasNext: current < totalPages
    };
  }

  throw new Error("Unrecognized API response format");
}

// -----------------------------
// Retry Logic
// -----------------------------
async function fetchWithRetry(
  url: string,
  retries = 5,
  baseDelay = 2000
): Promise<any> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      headers: { "x-api-key": API_KEY },
    });

    console.log(`Attempt ${attempt}: ${url} → ${res.status}`);

    if (res.ok) return res.json();

    if ([429, 500, 502, 503].includes(res.status)) {
      const wait = baseDelay * Math.pow(2, attempt - 1);
      console.log(`Retryable error. Waiting ${wait}ms before retry...`);
      await sleep(wait);
      continue;
    }

    throw new Error(`Request failed: ${res.status} ${res.statusText}`);
  }

  throw new Error("Max retries reached");
}

// -----------------------------
// Fetch All Patients
// -----------------------------
async function fetchAllPatients() {
  let page = 1;
  const limit = 5;
  let all: any[] = [];

  while (true) {
    const url = `${BASE_URL}/patients?page=${page}&limit=${limit}`;
    const raw = await fetchWithRetry(url);

    const { patients, hasNext } = normalizeApiResponse(raw);

    all = all.concat(patients);

    if (!hasNext) break;

    page++;
    await sleep(2000);
  }

  return all;
}

// Replace/augment validation + scoring helpers with robust parsers
function parseBP(bp: any) {
  if (!bp || typeof bp !== "string") return { valid: false, systolic: null, diastolic: null };
  const parts = bp.split("/").map((s: string) => s.trim());
  if (parts.length !== 2) return { valid: false, systolic: null, diastolic: null };
  const sys = Number(parts[0]);
  const dia = Number(parts[1]);
  if (isNaN(sys) || isNaN(dia) || sys <= 0 || dia <= 0) return { valid: false, systolic: null, diastolic: null };
  return { valid: true, systolic: sys, diastolic: dia };
}

function isInvalidBP(bp: any): boolean {
  return !parseBP(bp).valid;
}

function isInvalidTemp(temp: any): boolean {
  if (temp === null || temp === undefined || temp === "") return true;
  const t = Number(temp);
  return isNaN(t) || t <= 0 || t > 120;
}

function isInvalidAge(age: any): boolean {
  if (age === null || age === undefined || age === "") return true;
  const a = Number(age);
  return isNaN(a) || a <= 0 || a > 120;
}

// Scoring that uses parsed numeric values and exact boundaries from the spec
function scoreBloodPressure(bp: string): number {
  const parsed = parseBP(bp);
  if (!parsed.valid) return 0;
  const systolic = parsed.systolic!;
  const diastolic = parsed.diastolic!;

  // Apply corrected rules (use higher risk if readings fall into different categories)
  if (systolic < 120 && diastolic < 80) return 0;
  if (systolic >= 120 && systolic <= 129 && diastolic < 80) return 1;
  if ((systolic >= 130 && systolic <= 139) || (diastolic >= 80 && diastolic <= 89)) return 2;
  if (systolic >= 140 || diastolic >= 90) return 3;

  return 0;
}

function scoreTemperature(temp: any): number {
  const t = Number(temp);
  if (isNaN(t)) return 0;
  if (t <= 99.5) return 0;
  if (t >= 99.6 && t <=100.9) return 1;
  if (t >= 101.0) return 2;
  return 0;
}

function scoreAge(age: any): number {
  const a = Number(age);
  if (isNaN(a)) return 0;

  if (a < 40) return 0;        // Under 40
  if (a <= 65) return 1;       // 40–65 inclusive
  return 2;                    // Over 65
}

// -----------------------------
// Process Patients (with diagnostics)
// -----------------------------
function processPatients(patients: any[]) {
  const high_risk_patients: string[] = [];
  const fever_patients: string[] = [];
  const data_quality_issues: string[] = [];

  for (const p of patients) {
    const bpParsed = parseBP(p.blood_pressure);
    const invalidBP = !bpParsed.valid;
    const invalidTemp = isInvalidTemp(p.temperature);
    const invalidAgeFlag = isInvalidAge(p.age);

    if (invalidBP || invalidTemp || invalidAgeFlag) {
      data_quality_issues.push(p.patient_id);
    }

    // Fever detection independent of validity
    const tempNum = Number(p.temperature);
    if (!isNaN(tempNum) && tempNum >= 99.6) {
      fever_patients.push(p.patient_id);
    }

    // Scores (invalid categories contribute 0)
    const bpScore = invalidBP ? 0 : scoreBloodPressure(p.blood_pressure);
    const tempScore = invalidTemp ? 0 : scoreTemperature(p.temperature);
    const ageScore = invalidAgeFlag ? 0 : scoreAge(p.age);
    const total = bpScore + tempScore + ageScore;

    // Only patients with all valid fields are eligible for "high-risk" per spec
    const allValid = !invalidBP && !invalidTemp && !invalidAgeFlag;

    const isHighRisk =
          allValid &&
          total >= 4;

        if (isHighRisk) high_risk_patients.push(p.patient_id);

    // Diagnostic log to help tune/inspect without hardcoding
    console.log({
      id: p.patient_id,
      bp: p.blood_pressure,
      parsedBP: bpParsed,
      invalidBP,
      invalidTemp,
      invalidAge: invalidAgeFlag,
      bpScore,
      tempScore,
      ageScore,
      total,
      eligible: allValid,
      highRisk: isHighRisk
    });
  }

  return {
    high_risk_patients,
    fever_patients,
    data_quality_issues,
  };
}

// -----------------------------
// API Route
// -----------------------------
export async function GET() {
  try {
    console.log("Starting assessment...");
    console.log("Using API Key:", API_KEY);

    const patients = await fetchAllPatients();
    const results = processPatients(patients);

    console.log("Assessment Results:", results);

    return NextResponse.json({
      ok: true,
      results,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err.message },
      { status: 500 }
    );
  }
}