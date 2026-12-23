import {
  DisposeBag,
  getOwnerDocument,
  isComposingKeyEvent,
  type Destroyable,
} from "@pretty-aui/core/dom";
import { mountDialog } from "./dialog.js";
import { createIcon, setButtonIcon } from "./icons.js";

export interface DirectoryPickerBreadcrumb {
  readonly label: string;
  readonly path: string;
}

export interface DirectoryPickerEntry {
  readonly name: string;
  readonly path: string;
  readonly isHidden?: boolean;
}

export interface DirectoryPickerListing {
  readonly currentPath: string;
  readonly parentPath?: string;
  readonly breadcrumbs: readonly DirectoryPickerBreadcrumb[];
  readonly entries: readonly DirectoryPickerEntry[];
  readonly truncated?: boolean;
}

export interface DirectoryPickerLabels {
  readonly dialogTitle?: string;
  readonly closeDialog?: string;
  readonly pathInputAria?: string;
  readonly editPathHint?: string;
  readonly parentFolder?: string;
  readonly emptyDirectory?: string;
  readonly truncatedNotice?: string;
  readonly showHidden?: string;
  readonly newFolder?: string;
  readonly newFolderPlaceholder?: string;
  readonly create?: string;
  readonly cancel?: string;
  readonly openFolder?: string;
}

export interface MountDirectoryPickerOptions {
  readonly doc?: Document;
  readonly dialogHost?: HTMLElement;
  readonly labels?: DirectoryPickerLabels;
  readonly listDirectory: (params: {
    readonly path?: string;
    readonly showHidden?: boolean;
  }) => Promise<DirectoryPickerListing>;
  readonly createDirectory?: (params: {
    readonly parentPath: string;
    readonly name: string;
  }) => Promise<{ readonly path: string; readonly name: string }>;
  readonly onPick: (selectedPath: string) => void | Promise<void>;
}

export interface MountedDirectoryPicker extends Destroyable {
  readonly dialog: HTMLDialogElement;
  readonly isOpen: boolean;
  open(initialPath?: string, opener?: HTMLElement | null): void;
  close(): void;
}

export function mountDirectoryPicker(
  options: MountDirectoryPickerOptions,
): MountedDirectoryPicker {
  const doc =
    options.doc ??
    (options.dialogHost ? getOwnerDocument(options.dialogHost) : document);
  const bag = new DisposeBag();
  const labels = options.labels;

  const dialog = doc.createElement("dialog");
  dialog.className = "aui-root aui-dialog aui-directory-picker";
  dialog.setAttribute("closedby", "any");

  const header = doc.createElement("header");
  header.className = "aui-dialog__header";
  const titleEl = doc.createElement("h2");
  titleEl.className = "aui-dialog__title";
  titleEl.textContent = labels?.dialogTitle ?? "Select workspace directory";
  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "aui-btn aui-btn--ghost";
  setButtonIcon(closeBtn, "close", labels?.closeDialog ?? "Close");
  header.append(titleEl, closeBtn);

  const body = doc.createElement("div");
  body.className = "aui-dialog__body aui-directory-picker__body";

  const pathBar = doc.createElement("div");
  pathBar.className = "aui-directory-picker__pathbar";
  const breadcrumbsNav = doc.createElement("nav");
  breadcrumbsNav.className = "aui-directory-picker__breadcrumbs";
  breadcrumbsNav.setAttribute("aria-label", "Path");
  const editPathBtn = doc.createElement("button");
  editPathBtn.type = "button";
  editPathBtn.className =
    "aui-btn aui-btn--ghost aui-directory-picker__path-edit";
  editPathBtn.textContent = labels?.editPathHint ?? "Edit path";

  const pathForm = doc.createElement("form");
  pathForm.className = "aui-directory-picker__path-form";
  pathForm.hidden = true;
  const pathInput = doc.createElement("input");
  pathInput.type = "text";
  pathInput.className = "aui-input";
  pathInput.setAttribute(
    "aria-label",
    labels?.pathInputAria ?? "Directory path",
  );
  pathForm.appendChild(pathInput);
  pathBar.append(breadcrumbsNav, editPathBtn, pathForm);

  const errorBanner = doc.createElement("div");
  errorBanner.className = "aui-banner";
  errorBanner.dataset["tone"] = "error";
  errorBanner.setAttribute("role", "alert");
  errorBanner.hidden = true;

  const listEl = doc.createElement("div");
  listEl.className = "aui-directory-picker__list";
  listEl.setAttribute("role", "listbox");
  listEl.setAttribute(
    "aria-label",
    labels?.dialogTitle ?? "Select workspace directory",
  );

  const truncatedNote = doc.createElement("p");
  truncatedNote.className = "aui-directory-picker__note";
  truncatedNote.hidden = true;
  truncatedNote.textContent =
    labels?.truncatedNotice ??
    "Showing first 500 folders; edit the path above to jump directly.";

  const newFolderForm = doc.createElement("form");
  newFolderForm.className = "aui-directory-picker__new-form";
  newFolderForm.hidden = true;
  const newFolderInput = doc.createElement("input");
  newFolderInput.type = "text";
  newFolderInput.className = "aui-input";
  newFolderInput.maxLength = 128;
  newFolderInput.placeholder = labels?.newFolderPlaceholder ?? "Folder name";
  newFolderInput.setAttribute("aria-label", newFolderInput.placeholder);
  const createConfirmBtn = doc.createElement("button");
  createConfirmBtn.type = "submit";
  createConfirmBtn.className = "aui-btn";
  createConfirmBtn.textContent = labels?.create ?? "Create";
  const createCancelBtn = doc.createElement("button");
  createCancelBtn.type = "button";
  createCancelBtn.className = "aui-btn aui-btn--ghost";
  createCancelBtn.textContent = labels?.cancel ?? "Cancel";
  newFolderForm.append(newFolderInput, createConfirmBtn, createCancelBtn);

  const footer = doc.createElement("footer");
  footer.className = "aui-directory-picker__footer";

  const footerLeft = doc.createElement("div");
  footerLeft.className = "aui-session__controls";
  const hiddenLabel = doc.createElement("label");
  hiddenLabel.className = "aui-directory-picker__hidden-toggle";
  const hiddenCheckbox = doc.createElement("input");
  hiddenCheckbox.type = "checkbox";
  const hiddenCaption = doc.createElement("span");
  hiddenCaption.textContent = labels?.showHidden ?? "Show hidden";
  hiddenLabel.append(hiddenCheckbox, hiddenCaption);
  footerLeft.appendChild(hiddenLabel);

  const newFolderBtn = doc.createElement("button");
  newFolderBtn.type = "button";
  newFolderBtn.className = "aui-btn aui-btn--ghost";
  newFolderBtn.append(
    createIcon({ doc, name: "folder-plus", size: 14 }),
    doc.createTextNode(labels?.newFolder ?? "New folder"),
  );
  newFolderBtn.hidden = !options.createDirectory;
  footerLeft.appendChild(newFolderBtn);

  const footerRight = doc.createElement("div");
  footerRight.className = "aui-session__controls";
  const cancelBtn = doc.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "aui-btn aui-btn--ghost";
  cancelBtn.textContent = labels?.cancel ?? "Cancel";
  const openBtn = doc.createElement("button");
  openBtn.type = "button";
  openBtn.className = "aui-btn aui-btn--primary";
  openBtn.textContent = labels?.openFolder ?? "Open";
  footerRight.append(cancelBtn, openBtn);

  footer.append(footerLeft, footerRight);
  body.append(
    pathBar,
    errorBanner,
    listEl,
    truncatedNote,
    newFolderForm,
    footer,
  );
  dialog.append(header, body);
  (options.dialogHost ?? doc.body).appendChild(dialog);

  let listing: DirectoryPickerListing | null = null;
  let selectedEntryPath: string | null = null;
  let showHidden = false;
  let editingPath = false;
  let creatingFolder = false;
  let openSessionSeq = 0;
  let requestSeq = 0;
  let activeListTicket = 0;
  let opSeq = 0;
  let activeOpTicket = 0;

  const syncControls = () => {
    const busyOrLoading = activeOpTicket !== 0 || activeListTicket !== 0;
    createConfirmBtn.disabled = activeOpTicket !== 0;
    newFolderBtn.disabled = busyOrLoading || !listing;
    editPathBtn.disabled = busyOrLoading || !listing;
    openBtn.disabled = busyOrLoading || !listing?.currentPath;
  };

  const setError = (msg: string | null) => {
    errorBanner.hidden = !msg;
    errorBanner.textContent = msg ?? "";
  };

  const syncPathMode = () => {
    breadcrumbsNav.hidden = editingPath;
    editPathBtn.hidden = editingPath;
    pathForm.hidden = !editingPath;
    if (editingPath) {
      pathInput.value = listing?.currentPath ?? "";
      pathInput.focus();
      pathInput.select();
    }
  };

  const syncNewFolderMode = (openForm: boolean) => {
    creatingFolder = openForm;
    newFolderForm.hidden = !openForm;
    if (openForm) {
      newFolderInput.value = "";
      newFolderInput.focus();
    }
  };

  const renderListing = () => {
    breadcrumbsNav.replaceChildren();
    listEl.replaceChildren();

    if (!listing) {
      truncatedNote.hidden = true;
      syncControls();
      return;
    }

    listing.breadcrumbs.forEach((crumb, idx) => {
      if (idx > 0) {
        const sep = doc.createElement("span");
        sep.className = "aui-directory-picker__crumb-sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "/";
        breadcrumbsNav.appendChild(sep);
      }
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "aui-btn aui-btn--ghost aui-directory-picker__crumb";
      btn.textContent = crumb.label;
      btn.title = crumb.path;
      if (idx === listing!.breadcrumbs.length - 1) {
        btn.setAttribute("aria-current", "location");
      }
      btn.addEventListener("click", () => {
        void loadPath(crumb.path);
      });
      breadcrumbsNav.appendChild(btn);
    });

    const visibleEntries = listing.entries.filter(
      (e) => showHidden || !e.isHidden,
    );

    if (listing.parentPath) {
      const upBtn = doc.createElement("button");
      upBtn.type = "button";
      upBtn.className = "aui-menu__item aui-directory-picker__entry";
      upBtn.setAttribute("role", "option");
      upBtn.setAttribute("aria-selected", "false");
      const upLabel = labels?.parentFolder ?? "Parent folder";
      upBtn.dataset["dirPath"] = listing.parentPath;
      upBtn.dataset["isParent"] = "true";
      upBtn.setAttribute("aria-label", upLabel);
      upBtn.title = listing.parentPath;
      const upIcon = createIcon({ doc, name: "folder", size: 14 });
      const upName = doc.createElement("span");
      upName.className = "aui-picker-name";
      upName.textContent = "..";
      upBtn.append(upIcon, upName);
      upBtn.addEventListener("click", () => {
        void loadPath(listing!.parentPath);
      });
      listEl.appendChild(upBtn);
    }

    if (visibleEntries.length === 0) {
      const emptyEl = doc.createElement("p");
      emptyEl.className = "aui-organizer__empty";
      emptyEl.textContent = labels?.emptyDirectory ?? "No subfolders";
      listEl.appendChild(emptyEl);
    } else {
      for (const entry of visibleEntries) {
        const isSelected = selectedEntryPath === entry.path;
        const row = doc.createElement("button");
        row.type = "button";
        row.className = "aui-menu__item aui-directory-picker__entry";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(isSelected));
        row.dataset["dirPath"] = entry.path;
        row.title = entry.path;

        const icon = createIcon({ doc, name: "folder", size: 14 });
        const nameEl = doc.createElement("span");
        nameEl.className = "aui-picker-name";
        nameEl.textContent = entry.name;
        const stepIcon = createIcon({ doc, name: "chevron-right", size: 12 });
        row.append(icon, nameEl, stepIcon);

        row.addEventListener("click", () => {
          selectedEntryPath = entry.path;
          renderListing();
          const refreshed = Array.from(
            listEl.querySelectorAll<HTMLButtonElement>("button[data-dir-path]"),
          ).find((btn) => btn.dataset["dirPath"] === entry.path);
          refreshed?.focus({ preventScroll: true });
        });
        row.addEventListener("dblclick", () => {
          void loadPath(entry.path);
        });
        listEl.appendChild(row);
      }
    }

    truncatedNote.hidden = !listing.truncated;
    syncControls();
    const optionEls = Array.from(
      listEl.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
    );
    const activeOpt =
      optionEls.find((b) => b.getAttribute("aria-selected") === "true") ??
      optionEls[0];
    for (const opt of optionEls) {
      opt.tabIndex = opt === activeOpt ? 0 : -1;
    }
  };

  async function loadPath(
    targetPath?: string,
    preselectChildPath?: string,
  ): Promise<void> {
    const sessionTicket = openSessionSeq;
    const ticket = ++requestSeq;
    activeListTicket = ticket;
    setError(null);
    listEl.setAttribute("aria-busy", "true");
    syncControls();
    try {
      const next = await options.listDirectory({
        ...(targetPath ? { path: targetPath } : {}),
        showHidden: true,
      });
      if (
        ticket !== requestSeq ||
        sessionTicket !== openSessionSeq ||
        bag.isDestroyed
      ) {
        return;
      }
      activeListTicket = 0;
      listEl.removeAttribute("aria-busy");
      listing = next;
      selectedEntryPath = preselectChildPath ?? null;
      editingPath = false;
      syncPathMode();
      renderListing();
    } catch (err) {
      if (
        ticket !== requestSeq ||
        sessionTicket !== openSessionSeq ||
        bag.isDestroyed
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (ticket === activeListTicket) {
        activeListTicket = 0;
        if (!bag.isDestroyed) {
          listEl.removeAttribute("aria-busy");
          syncControls();
        }
      }
    }
  }

  async function confirmPick(): Promise<void> {
    if (activeOpTicket !== 0 || activeListTicket !== 0 || !listing) return;
    const chosen = selectedEntryPath ?? listing.currentPath;
    if (!chosen) return;
    const sessionTicket = openSessionSeq;
    const myOp = ++opSeq;
    activeOpTicket = myOp;
    syncControls();
    setError(null);
    try {
      await options.onPick(chosen);
      if (
        !bag.isDestroyed &&
        sessionTicket === openSessionSeq &&
        myOp === activeOpTicket
      ) {
        dialogBehavior.close("selection");
      }
    } catch (err) {
      if (
        !bag.isDestroyed &&
        sessionTicket === openSessionSeq &&
        myOp === activeOpTicket
      ) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (myOp === activeOpTicket) {
        activeOpTicket = 0;
        if (!bag.isDestroyed) {
          syncControls();
        }
      }
    }
  }

  const dialogBehavior = mountDialog(dialog, {
    contentHost: body,
    closeButtons: [closeBtn, cancelBtn],
    closeOnBackdrop: true,
    closeOnEscape: false,
    onOpenChange(isOpen) {
      if (!isOpen) {
        openSessionSeq += 1;
        requestSeq += 1;
        opSeq += 1;
        activeListTicket = 0;
        activeOpTicket = 0;
        listing = null;
        selectedEntryPath = null;
        editingPath = false;
        listEl.removeAttribute("aria-busy");
        syncPathMode();
        syncNewFolderMode(false);
        setError(null);
        renderListing();
      }
    },
  });
  bag.add(dialogBehavior);

  bag.listen(editPathBtn, "click", () => {
    editingPath = true;
    syncPathMode();
  });

  bag.listen(pathForm, "submit", (event: SubmitEvent) => {
    event.preventDefault();
    const next = pathInput.value.trim();
    if (next) {
      void loadPath(next);
    } else {
      editingPath = false;
      syncPathMode();
    }
  });

  bag.listen(hiddenCheckbox, "change", () => {
    showHidden = hiddenCheckbox.checked;
    if (
      selectedEntryPath &&
      !showHidden &&
      listing?.entries.find((e) => e.path === selectedEntryPath)?.isHidden
    ) {
      selectedEntryPath = null;
    }
    renderListing();
  });

  bag.listen(newFolderBtn, "click", () => {
    syncNewFolderMode(!creatingFolder);
  });

  bag.listen(createCancelBtn, "click", () => {
    syncNewFolderMode(false);
    newFolderBtn.focus({ preventScroll: true });
  });

  bag.listen(newFolderForm, "submit", (event: SubmitEvent) => {
    event.preventDefault();
    if (
      !options.createDirectory ||
      !listing ||
      activeOpTicket !== 0 ||
      activeListTicket !== 0
    ) {
      return;
    }
    const name = newFolderInput.value.trim();
    if (!name) return;
    const targetParent = selectedEntryPath ?? listing.currentPath;
    const sessionTicket = openSessionSeq;
    const myOp = ++opSeq;
    activeOpTicket = myOp;
    syncControls();
    setError(null);
    void (async () => {
      try {
        const created = await options.createDirectory!({
          parentPath: targetParent,
          name,
        });
        if (
          bag.isDestroyed ||
          sessionTicket !== openSessionSeq ||
          myOp !== activeOpTicket
        ) {
          return;
        }
        activeOpTicket = 0;
        syncNewFolderMode(false);
        await loadPath(targetParent, created.path);
      } catch (err) {
        if (
          !bag.isDestroyed &&
          sessionTicket === openSessionSeq &&
          myOp === activeOpTicket
        ) {
          setError(err instanceof Error ? err.message : String(err));
          newFolderInput.focus();
        }
      } finally {
        if (myOp === activeOpTicket) {
          activeOpTicket = 0;
          if (!bag.isDestroyed) {
            syncControls();
            renderListing();
          }
        }
      }
    })();
  });

  bag.listen(openBtn, "click", () => {
    void confirmPick();
  });

  bag.listen(listEl, "focusin", (event: FocusEvent) => {
    const target = event.target as HTMLElement | null;
    if (
      target?.tagName === "BUTTON" &&
      target.getAttribute("role") === "option"
    ) {
      for (const opt of Array.from(
        listEl.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
      )) {
        opt.tabIndex = opt === target ? 0 : -1;
      }
    }
  });

  bag.listen(listEl, "keydown", (event: KeyboardEvent) => {
    if (isComposingKeyEvent(event)) return;
    const optionsEls = Array.from(
      listEl.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
    );
    if (optionsEls.length === 0) return;
    const idx = optionsEls.indexOf(doc.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next =
        event.key === "ArrowDown"
          ? idx + 1
          : (idx < 0 ? optionsEls.length : idx) - 1;
      const btn = optionsEls[(next + optionsEls.length) % optionsEls.length];
      btn?.focus();
    } else if (event.key === "ArrowRight" && idx >= 0) {
      const target = optionsEls[idx];
      const dir = target?.dataset["dirPath"];
      if (dir && target?.dataset["isParent"] !== "true") {
        event.preventDefault();
        void loadPath(dir);
      }
    } else if (event.key === "Backspace" && listing?.parentPath) {
      event.preventDefault();
      void loadPath(listing.parentPath);
    }
  });

  bag.listen(dialog, "keydown", (event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      isComposingKeyEvent(event)
    ) {
      return;
    }
    if (creatingFolder) {
      event.preventDefault();
      event.stopPropagation();
      syncNewFolderMode(false);
      newFolderBtn.focus({ preventScroll: true });
      return;
    }
    if (editingPath) {
      event.preventDefault();
      event.stopPropagation();
      editingPath = false;
      syncPathMode();
      editPathBtn.focus({ preventScroll: true });
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    dialogBehavior.close("escape");
  });

  return {
    dialog,
    get isOpen() {
      return dialogBehavior.isOpen;
    },
    open(initialPath?: string, opener?: HTMLElement | null) {
      openSessionSeq += 1;
      requestSeq += 1;
      opSeq += 1;
      activeListTicket = 0;
      activeOpTicket = 0;
      listing = null;
      selectedEntryPath = null;
      editingPath = false;
      setError(null);
      syncPathMode();
      syncNewFolderMode(false);
      renderListing();
      dialogBehavior.open(opener ?? undefined);
      void loadPath(initialPath);
    },
    close() {
      dialogBehavior.close("programmatic");
    },
    destroy() {
      openSessionSeq += 1;
      requestSeq += 1;
      opSeq += 1;
      activeListTicket = 0;
      activeOpTicket = 0;
      bag.destroy();
      dialog.remove();
    },
  };
}
