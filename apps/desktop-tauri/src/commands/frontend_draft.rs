// SPDX-License-Identifier: Apache-2.0
//! Main-window-only, owner-checked commands for the native Draft service.

use tauri::{State, WebviewWindow};

use crate::{
    commands::frontend_files::verify_trusted_window,
    schemas::draft::{
        DraftCompileRequest, DraftDocumentResult, DraftError, DraftErrorCode,
        DraftParagraphRequest, DraftSavePdfRequest, DraftSavedPdfReceipt, DraftStopReceipt,
        DraftTakeoverReceipt, DraftWorkspaceRequest,
    },
    schemas::protocol::OwnerId,
    state::desktop::FrontendFilesState,
    state::draft::FrontendDraftState,
};

fn denied() -> DraftError {
    DraftError::new(
        DraftErrorCode::WorkspaceDenied,
        "The calling window is not authorized for this Draft workspace.",
    )
}

fn trusted_owner(
    window: &WebviewWindow,
    files: &FrontendFilesState,
) -> Result<OwnerId, DraftError> {
    verify_trusted_window(window, files).map_err(|_| denied())
}

fn publish_delivery(
    files: &FrontendFilesState,
    draft: &FrontendDraftState,
    owner: &OwnerId,
    mut delivery: crate::services::draft_service::DraftDelivery,
) -> Result<DraftDocumentResult, DraftError> {
    let mut token = None;
    if let Some(pdf) = delivery.pdf.take() {
        draft.cache_success(owner, &delivery, &pdf)?;
        let identity = &delivery.result.identity;
        let grant = files
            .workspace_grant(owner, &identity.workspace_id)
            .map_err(|_| denied())?;
        token = Some(
            files
                .publish_file_pdf(
                    owner,
                    &identity.workspace_id,
                    &grant,
                    identity.entry_path.clone(),
                    identity.saved_revision.clone(),
                    pdf,
                )
                .map_err(|_| {
                    DraftError::new(
                        DraftErrorCode::StaleWorkspace,
                        "The workspace changed before the Draft PDF could be published.",
                    )
                })?,
        );
    }
    Ok(FrontendDraftState::publishable_result(delivery, token))
}

async fn run_draft_blocking<T, F>(
    window: &WebviewWindow,
    files: &FrontendFilesState,
    draft: &FrontendDraftState,
    workspace_id: &crate::schemas::protocol::WorkspaceId,
    worker_err: &'static str,
    op: F,
) -> Result<T, DraftError>
where
    T: Send + 'static,
    F: FnOnce(FrontendDraftState, OwnerId) -> Result<T, DraftError> + Send + 'static,
{
    let owner = trusted_owner(window, files)?;
    files.workspace_grant(&owner, workspace_id).map_err(|_| denied())?;
    let runtime = draft.clone();
    tauri::async_runtime::spawn_blocking(move || op(runtime, owner))
        .await
        .map_err(|_| DraftError::new(DraftErrorCode::Internal, worker_err))?
}

#[tauri::command]
pub(crate) async fn frontend_draft_compile(
    window: WebviewWindow,
    files: State<'_, FrontendFilesState>,
    draft: State<'_, FrontendDraftState>,
    request: DraftCompileRequest,
) -> Result<DraftDocumentResult, DraftError> {
    let ws = request.workspace_id.clone();
    let delivery = run_draft_blocking(&window, &files, &draft, &ws, "Draft worker failed.", move |rt, owner| {
        rt.compile(&owner, request)
    })
    .await?;
    let owner = trusted_owner(&window, &files)?;
    publish_delivery(&files, &draft, &owner, delivery)
}

#[tauri::command]
pub(crate) async fn frontend_draft_typeset_paragraph(
    window: WebviewWindow,
    files: State<'_, FrontendFilesState>,
    draft: State<'_, FrontendDraftState>,
    request: DraftParagraphRequest,
) -> Result<DraftDocumentResult, DraftError> {
    let ws = request.workspace_id.clone();
    let delivery = run_draft_blocking(
        &window,
        &files,
        &draft,
        &ws,
        "Draft paragraph worker failed.",
        move |rt, owner| rt.typeset_paragraph(&owner, request),
    )
    .await?;
    let owner = trusted_owner(&window, &files)?;
    publish_delivery(&files, &draft, &owner, delivery)
}

#[tauri::command]
pub(crate) async fn frontend_draft_stop(
    window: WebviewWindow,
    files: State<'_, FrontendFilesState>,
    draft: State<'_, FrontendDraftState>,
    request: DraftWorkspaceRequest,
) -> Result<DraftStopReceipt, DraftError> {
    let ws = request.workspace_id.clone();
    let stopped = run_draft_blocking(&window, &files, &draft, &ws, "Draft stop worker failed.", move |rt, owner| {
        rt.stop(&owner, &request)
    })
    .await?;
    Ok(DraftStopReceipt { stopped })
}

#[tauri::command]
pub(crate) async fn frontend_draft_takeover(
    window: WebviewWindow,
    files: State<'_, FrontendFilesState>,
    draft: State<'_, FrontendDraftState>,
    request: DraftWorkspaceRequest,
) -> Result<DraftTakeoverReceipt, DraftError> {
    let ws = request.workspace_id.clone();
    let preempted = run_draft_blocking(
        &window,
        &files,
        &draft,
        &ws,
        "Draft takeover worker failed.",
        move |rt, owner| rt.takeover(&owner, &request),
    )
    .await?;
    Ok(DraftTakeoverReceipt { preempted })
}

#[tauri::command]
pub(crate) async fn frontend_draft_save_pdf(
    window: WebviewWindow,
    files: State<'_, FrontendFilesState>,
    draft: State<'_, FrontendDraftState>,
    request: DraftSavePdfRequest,
) -> Result<DraftSavedPdfReceipt, DraftError> {
    let ws = request.workspace_id.clone();
    let write = run_draft_blocking(
        &window,
        &files,
        &draft,
        &ws,
        "Draft PDF save worker failed.",
        move |rt, owner| rt.save_pdf(&owner, request),
    )
    .await?;
    Ok(DraftSavedPdfReceipt { write })
}

#[cfg(test)]
#[path = "../../tests/unit/frontend_draft.rs"]
mod tests;
