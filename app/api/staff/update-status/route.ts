import { NextResponse, after } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getAuthContext } from "@/lib/auth/server";
import { hasValidMfaCookie } from "@/lib/auth/mfaCookie";
import { isAdminRole, isStaffRole } from "@/lib/auth/roles";
import { logActivity } from "@/lib/activityLog";
import { hasReceivedCredentials } from "@/lib/applicationVisibility";
import { isWalkInRecord } from "@/lib/walkInEnrollment";
import { syncStudentProfile } from "@/lib/studentProfiles";
import {
  getEnrollmentStatusLabel,
  isFinalEnrollmentStatus,
  normalizeEnrollmentStatus,
} from "@/lib/enrollmentStatus";
import { getMailConfig } from "@/lib/mailer";
import {
  fetchAssignedSection,
  resolveStudentEmail,
  resolveStudentName,
  sendEnrollmentStatusEmail,
  type ApplicationRecord,
} from "@/lib/enrollmentEmails";

export const maxDuration = 60;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_REMARKS_LENGTH = 1000;

type UpdateStatusBody = {
  applicationId?: unknown;
  status?: unknown;
  remarks?: unknown;
};

export async function POST(request: Request) {
  try {
    const auth = await getAuthContext();

    if (!auth.user) {
      return NextResponse.json(
        {
          success: false,
          error: "Your staff session has expired. Please sign in again.",
        },
        { status: 401 }
      );
    }

    if (!isStaffRole(auth.role) && !isAdminRole(auth.role)) {
      return NextResponse.json(
        {
          success: false,
          error: "This account is not authorized to update enrollment status.",
        },
        { status: 403 }
      );
    }

    const mfaArea = isAdminRole(auth.role) ? "admin" : "staff";
    const mfaValid = await hasValidMfaCookie(mfaArea, auth.user.id);

    if (!mfaValid) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Your verification has expired. Sign in again through the portal to continue.",
        },
        { status: 403 }
      );
    }

    let body: UpdateStatusBody;

    try {
      body = (await request.json()) as UpdateStatusBody;
    } catch {
      return NextResponse.json(
        { success: false, error: "Invalid request body." },
        { status: 400 }
      );
    }

    const applicationId =
      typeof body.applicationId === "string"
        ? body.applicationId.trim()
        : "";

    if (!UUID_PATTERN.test(applicationId)) {
      return NextResponse.json(
        { success: false, error: "A valid application ID is required." },
        { status: 400 }
      );
    }

    const targetStatus = normalizeEnrollmentStatus(body.status);
    const rawRemarks =
      typeof body.remarks === "string" ? body.remarks.trim() : "";
    const targetRemark =
      rawRemarks.length > MAX_REMARKS_LENGTH
        ? rawRemarks.slice(0, MAX_REMARKS_LENGTH)
        : rawRemarks;

    const supabaseUrl =
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      "https://tmrimwhwwvojbsztnbxf.supabase.co";
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseKey) {
      return NextResponse.json(
        { success: false, error: "Supabase service configuration is missing." },
        { status: 500 }
      );
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
    });

    const { data: application, error: fetchError } = await supabaseAdmin
      .from("student_applications")
      .select("*")
      .eq("id", applicationId)
      .maybeSingle();

    if (fetchError) {
      return NextResponse.json(
        {
          success: false,
          error: `Could not load the application: ${fetchError.message}`,
        },
        { status: 500 }
      );
    }

    if (!application) {
      return NextResponse.json(
        { success: false, error: "The application was not found." },
        { status: 404 }
      );
    }

    const applicationRecord = application as ApplicationRecord;

    if (!hasReceivedCredentials(applicationRecord)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "This application is not available yet because the student has not received their login credentials.",
        },
        { status: 409 }
      );
    }

    const walkIn = isWalkInRecord(applicationRecord);
    const previousStatus = normalizeEnrollmentStatus(applicationRecord.status);
    const now = new Date().toISOString();

    // Only final decisions are locked. "denied" means the student still needs
    // to submit missing/unclear requirements, so staff can review it again
    // after the student resubmits.
    const statusLocked =
      applicationRecord.status_locked === true ||
      isFinalEnrollmentStatus(previousStatus);

    if (statusLocked) {
      return NextResponse.json(
        {
          success: false,
          error:
            "This student's enrollment status has already been finalized and can no longer be changed.",
          data: {
            applicationId,
            status: previousStatus,
            statusLabel: getEnrollmentStatusLabel(previousStatus),
            statusLocked: true,
          },
        },
        { status: 409 }
      );
    }

    if (targetStatus === "pending") {
      return NextResponse.json(
        {
          success: false,
          error:
            "Select Enrolled, Denied, or Reject. Pending is the default status and cannot be saved as an update.",
        },
        { status: 400 }
      );
    }

    // Rejecting is a permanent removal. Delete the student's login account,
    // enrollment records, and profiles immediately so the student disappears
    // from every staff dashboard and from the admin user list.
    if (targetStatus === "rejected") {
      const studentEmail = await resolveStudentEmail(
        supabaseAdmin,
        applicationRecord
      );
      const studentName = resolveStudentName(applicationRecord);
      const userId = applicationRecord.user_id
        ? String(applicationRecord.user_id)
        : "";
      const emailToDelete =
        studentEmail ||
        String(applicationRecord.email || "").trim().toLowerCase();

      // Remove the auth account first so the student can no longer sign in.
      if (userId) {
        const { error: authDeleteError } =
          await supabaseAdmin.auth.admin.deleteUser(userId);

        if (
          authDeleteError &&
          !authDeleteError.message?.toLowerCase().includes("not found") &&
          authDeleteError.status !== 404
        ) {
          console.error("Reject enrollment auth delete error:", authDeleteError);
          return NextResponse.json(
            {
              success: false,
              error: `Could not remove the student's login account: ${authDeleteError.message}`,
            },
            { status: 500 }
          );
        }
      }

      const cleanupErrors: string[] = [];

      const { error: idDeleteError } = await supabaseAdmin
        .from("student_applications")
        .delete()
        .eq("id", applicationId);

      if (idDeleteError) cleanupErrors.push(idDeleteError.message);

      if (userId) {
        const { error: userDeleteError } = await supabaseAdmin
          .from("student_applications")
          .delete()
          .eq("user_id", userId);

        if (userDeleteError) cleanupErrors.push(userDeleteError.message);

        await supabaseAdmin.from("student_profiles").delete().eq("id", userId);
        await supabaseAdmin.from("profiles").delete().eq("id", userId);
      }

      if (emailToDelete) {
        // Use an exact match (not ilike): "_" in an email address is a SQL
        // wildcard and could otherwise match a different student's record.
        const { error: emailDeleteError } = await supabaseAdmin
          .from("student_applications")
          .delete()
          .eq("email", emailToDelete);

        if (emailDeleteError) cleanupErrors.push(emailDeleteError.message);
      }

      if (cleanupErrors.length > 0) {
        console.error("Reject enrollment cleanup errors:", cleanupErrors);
        return NextResponse.json(
          {
            success: false,
            error: `The student's login was removed, but some enrollment records could not be deleted: ${cleanupErrors.join(
              "; "
            )}`,
          },
          { status: 500 }
        );
      }

      const rejectActorType = isAdminRole(auth.role) ? "Admin" : "Staff";
      const rejectActorEmail = auth.user.email || "";

      after(async () => {
        try {
          let emailSent = false;
          let emailError: string | null = null;

          if (!walkIn && studentEmail) {
            const emailConfigured = Boolean(getMailConfig());

            if (!emailConfigured) {
              emailError =
                "The email service is not configured (SMTP credentials missing).";
            } else {
              try {
                await sendEnrollmentStatusEmail({
                  email: studentEmail,
                  studentName,
                  status: "rejected",
                  remarks: targetRemark,
                  section: null,
                });
                emailSent = true;
              } catch (err: unknown) {
                console.error("Rejection email dispatch error:", err);
                emailError =
                  err instanceof Error ? err.message : "SMTP sendMail error";
              }
            }
          }

          await logActivity({
            userType: rejectActorType,
            userEmail: rejectActorEmail,
            action: `Rejected Enrollment Application: ${
              studentEmail || emailToDelete || applicationId
            }`,
            details: {
              applicationId,
              previousStatus,
              newStatus: "rejected",
              studentEmail: studentEmail || emailToDelete || null,
              studentName,
              remarks: targetRemark || null,
              accountRemoved: true,
              emailSent,
              emailError,
              timestamp: now,
            },
          });
        } catch (bgError) {
          console.error("Background rejection task failed:", bgError);
        }
      });

      return NextResponse.json({
        success: true,
        data: {
          applicationId,
          status: "rejected",
          statusLabel: getEnrollmentStatusLabel("rejected"),
          registrar_remarks: targetRemark || null,
          statusChanged: true,
          removed: true,
          emailQueued: !walkIn && Boolean(studentEmail),
        },
        message: walkIn
          ? "Walk-in enrollment rejected and removed from the records."
          : "Student rejected. The enrollment record, profile, and login account were removed from the system.",
      });
    }

    const basePayload = {
      status: targetStatus,
      updated_at: now,
    };

    let updateResult = await supabaseAdmin
      .from("student_applications")
      .update({
        ...basePayload,
        registrar_remarks: targetRemark || null,
      })
      .eq("id", applicationId)
      .select("id, status, registrar_remarks")
      .maybeSingle();

    if (
      updateResult.error &&
      (updateResult.error.message?.includes("registrar_remarks") ||
        updateResult.error.code === "PGRST204" ||
        updateResult.error.code === "42703")
    ) {
      updateResult = await supabaseAdmin
        .from("student_applications")
        .update(basePayload)
        .eq("id", applicationId)
        .select("id, status")
        .maybeSingle();
    }

    if (updateResult.error) {
      return NextResponse.json(
        {
          success: false,
          error: `Could not save the status update: ${updateResult.error.message}`,
        },
        { status: 500 }
      );
    }

    if (!updateResult.data) {
      return NextResponse.json(
        {
          success: false,
          error:
            "The application was not found or could not be updated. Please refresh and try again.",
        },
        { status: 404 }
      );
    }

    const savedStatus = normalizeEnrollmentStatus(updateResult.data.status);

    if (savedStatus !== targetStatus) {
      return NextResponse.json(
        {
          success: false,
          error: `The database returned "${getEnrollmentStatusLabel(
            savedStatus
          )}" instead of "${getEnrollmentStatusLabel(
            targetStatus
          )}". The update was not saved.`,
        },
        { status: 409 }
      );
    }

    if (!walkIn) {
      await syncStudentProfile(supabaseAdmin, applicationId);
    }

    const savedRemark = Object.prototype.hasOwnProperty.call(
      updateResult.data,
      "registrar_remarks"
    )
      ? String(
        (updateResult.data as { registrar_remarks?: string | null })
          .registrar_remarks ?? ""
      )
      : null;

    const shouldNotify = !walkIn;
    const actorUserType = isAdminRole(auth.role) ? "Admin" : "Staff";
    const actorEmail = auth.user.email || "";

    after(async () => {
      try {
        let emailSent = false;
        let emailError: string | null = null;
        const emailConfigured = Boolean(getMailConfig());
        const studentEmail = shouldNotify
          ? await resolveStudentEmail(supabaseAdmin, applicationRecord)
          : null;
        const assignedSection = shouldNotify
          ? await fetchAssignedSection(supabaseAdmin, applicationRecord)
          : null;

        if (shouldNotify) {
          if (!studentEmail) {
            emailError =
              "No registered email address is on file for this application.";
          } else if (!emailConfigured) {
            emailError =
              "The email service is not configured (SMTP credentials missing).";
          } else {
            try {
              await sendEnrollmentStatusEmail({
                email: studentEmail,
                studentName: resolveStudentName(applicationRecord),
                status: targetStatus,
                remarks: targetRemark,
                section: assignedSection,
              });
              emailSent = true;
            } catch (err: unknown) {
              console.error("Enrollment status email dispatch error:", err);
              emailError =
                err instanceof Error ? err.message : "SMTP sendMail error";
            }
          }
        }

        await logActivity({
          userType: actorUserType,
          userEmail: actorEmail,
          action: `Updated Enrollment Status: ${getEnrollmentStatusLabel(
            targetStatus
          )}`,
          details: {
            applicationId,
            previousStatus,
            newStatus: targetStatus,
            studentEmail: studentEmail || null,
            remarks: targetRemark || null,
            statusChanged: true,
            emailSent,
            emailError,
            timestamp: now,
          },
        });
      } catch (bgError) {
        console.error("Background post-status-update task failed:", bgError);
      }
    });

    return NextResponse.json({
      success: true,
      data: {
        applicationId,
        status: targetStatus,
        statusLabel: getEnrollmentStatusLabel(targetStatus),
        registrar_remarks: savedRemark,
        statusChanged: true,
        emailQueued: shouldNotify,
      },
      message: `Enrollment status successfully updated to "${getEnrollmentStatusLabel(
        targetStatus
      )}".${shouldNotify ? " A notification email will be sent shortly." : ""}`,
    });
  } catch (error: unknown) {
    console.error("Error in staff update-status route:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Could not save the status update.",
      },
      { status: 500 }
    );
  }
}
