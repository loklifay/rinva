export interface IconDef {
    body: string;
    viewBox?: string;
    transform?: string;
}

export const icons = {
    settings: {
        body: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'
    },
    folder: {
        body: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>'
    },
    subfolders: {
        body: '<path d="M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"/><path d="M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"/><path d="M3 5a2 2 0 0 0 2 2h3"/><path d="M3 3v13a2 2 0 0 0 2 2h3"/>'
    },
    archive: {
        body: '<rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>'
    },
    gallery: {
        body: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>'
    },
    sort: {
        body: '<path d="M3 6h18M6 12h12M9 18h6"/>'
    },
    thumbnails: {
        body: '<rect x="2" y="16" width="5" height="5" rx="1"/><rect x="9" y="16" width="5" height="5" rx="1"/><rect x="16" y="16" width="5" height="5" rx="1"/><rect x="2" y="3" width="19" height="11" rx="2"/>'
    },
    info: {
        body: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>'
    },
    magnifier: {
        body: '<circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/><circle cx="11" cy="11" r="3"/>'
    },
    colorPicker: {
        body: '<path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.8-.1 2.6-.3"/><path d="M20 10c-.9-2.2-2.5-4-4.6-5.1"/><circle cx="12" cy="12" r="3"/><path d="M12 15v7"/><path d="M15 12h7"/>'
    },
    rotateLeft: {
        body: '<path d="M2.5 2v6h6M2.66 15.57a10 10 0 1 0 .57-8.38"/>'
    },
    rotateRight: {
        body: '<path d="M2.5 2v6h6M2.66 15.57a10 10 0 1 0 .57-8.38"/>',
        transform: 'scaleX(-1)'
    },
    flipHorizontal: {
        body: '<path d="M12 3v18"/><path d="M16 7l4 5-4 5"/><path d="M8 7l-4 5 4 5"/>'
    },
    flipVertical: {
        body: '<path d="M3 12h18"/><path d="M7 8l5-4 5 4"/><path d="M7 16l5 4 5-4"/>'
    },
    crop: {
        body: '<path d="M6 2v4M2 6h4M18 22v-4M22 18h-4"/><path d="M6 6h12v12H6z"/>'
    },
    convert: {
        body: '<path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="M10 20L20 10"/><path d="M4 4l6 6"/>'
    },
    resize: {
        body: '<path d="M21 21l-6-6m6 6v-4.8m0 4.8h-4.8"/><path d="M3 16.2V21m0 0h4.8M3 21l6-6"/><path d="M21 7.8V3m0 0h-4.8M21 3l-6 6"/><path d="M3 7.8V3m0 0h4.8M3 3l6 6"/>'
    },
    print: {
        body: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>'
    },
    designer: {
        body: '<path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="M2 2l7.586 7.586"/><circle cx="11" cy="11" r="2"/>'
    },
    zoomOut: {
        body: '<circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35M8 11h6"/>'
    },
    zoomIn: {
        body: '<circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35M11 8v6M8 11h6"/>'
    },
    zoomReset: {
        body: '<path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/><path d="M23 10v-4h-4M1 14v4h4"/>'
    },
    trashHistory: {
        body: '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M12 11v4l2 1"/>'
    },
    fitMode: {
        body: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h10M7 15h10M9 9v6M15 9v6"/>'
    },
    zoomActual: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><rect x="10.5" y="10.5" width="3" height="3"/>'
    },
    openFile: {
        body: '<path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/>'
    },
    save: {
        body: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>'
    },
    saveAs: {
        body: '<path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6"/><polyline points="7 3 7 8 13 8"/><path d="M18.5 13.5 21 16l-5 5h-2.5v-2.5z"/>'
    },
    copy: {
        body: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'
    },
    copyPath: {
        body: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'
    },
    duplicate: {
        body: '<rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/><path d="M15 12v6M12 15h6"/>'
    },
    openInExplorer: {
        body: '<path d="M10.7 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v4.1"/><circle cx="17" cy="17" r="3"/><path d="M21 21l-1.9-1.9"/>'
    },
    copyTo: {
        body: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/><path d="M12 10v6M9 13h6"/>'
    },
    moveTo: {
        body: '<path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1"/><path d="M2 13h10M9 16l3-3-3-3"/>'
    },
    externalLink: {
        body: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><path d="M10 14 21 3"/>'
    },
    delete: {
        body: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6M14 11v6"/>'
    },
    rename: {
        body: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>'
    },
    restoreLast: {
        body: '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>'
    },
    undo: {
        body: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'
    },
    redo: {
        body: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>'
    },
    fullscreen: {
        body: '<path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/>'
    },
    search: {
        body: '<circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/>'
    },
    findDuplicates: {
        body: '<rect x="3" y="3" width="12" height="12" rx="2"/><rect x="9" y="9" width="12" height="12" rx="2"/>'
    },
    removeBackground: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/><circle cx="15" cy="15" r="3"/><path d="M18 18l-1.5-1.5"/>'
    },
    compare: {
        body: '<rect x="2" y="4" width="9" height="16" rx="1"/><rect x="13" y="4" width="9" height="16" rx="1"/>'
    },
    slideshow: {
        body: '<path d="M5 3 19 12 5 21 5 3z"/>'
    },
    play: {
        body: '<path d="M6 4 20 12 6 20 6 4z"/>'
    },
    miniMap: {
        body: '<path d="M1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6z"/><path d="M8 2v16M16 6v16"/>'
    },
    histogram: {
        body: '<path d="M3 21V14M7.5 21V9M12 21V4M16.5 21V11M21 21V16"/><path d="M2 21h20"/>'
    },
    invertColors: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/>'
    },
    next: {
        body: '<polyline points="9 18 15 12 9 6"/>'
    },
    prev: {
        body: '<polyline points="15 18 9 12 15 6"/>'
    },
    first: {
        body: '<polyline points="11 17 6 12 11 7"/><polyline points="18 17 13 12 18 7"/>'
    },
    last: {
        body: '<polyline points="13 17 18 12 13 7"/><polyline points="6 17 11 12 6 7"/>'
    },
    prevFrame: {
        body: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 4v16M18 4v16"/><polyline points="13.5 9 10.5 12 13.5 15"/>'
    },
    nextFrame: {
        body: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 4v16M18 4v16"/><polyline points="10.5 9 13.5 12 10.5 15"/>'
    },
    toolbar: {
        body: '<rect x="2" y="15" width="20" height="6" rx="2"/><path d="M6 18h.01M10 18h.01M14 18h.01M18 18h.01"/><rect x="2" y="3" width="20" height="8" rx="2"/>'
    },
    separator: {
        body: '<path d="M12 3v18"/>'
    },
    grip: {
        body: '<circle cx="9" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.4" fill="currentColor" stroke="none"/>'
    },
    eye: {
        body: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>'
    },
    eyeOff: {
        body: '<path d="M9.9 5.2A10.9 10.9 0 0 1 12 5c6.4 0 10 7 10 7a18.5 18.5 0 0 1-3.2 4.2M6.6 6.6A18.5 18.5 0 0 0 2 12s3.6 7 10 7c2 0 3.8-.7 5.3-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M3 3l18 18"/>'
    },
    wallpaper: {
        body: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/><path d="M5 14l4-4 3 3 2-2 5 3"/>'
    },
    shuffle: {
        body: '<path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/>'
    },
    edit: {
        body: '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>'
    },
    image: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>'
    },
    check: {
        body: '<polyline points="20 6 9 17 4 12"/>'
    },
    reset: {
        body: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>'
    },
    layout: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/>'
    },
    chevronDown: {
        body: '<polyline points="6 9 12 15 18 9"/>'
    },
    menu: {
        body: '<path d="M4 7h16M4 12h16M4 17h16"/>'
    },
    more: {
        body: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>'
    },
    swapColors: {
        body: '<path d="M7 16V4M7 4L3 8M7 4l4 4M17 8v12M17 20l4-4M17 20l-4-4"/>'
    },
    resetColors: {
        body: '<rect x="3" y="3" width="11" height="11" fill="currentColor" stroke="none"/><rect x="10" y="10" width="11" height="11"/>'
    },
    chevronRight: {
        body: '<polyline points="9 18 15 12 9 6"/>'
    },
    lock: {
        body: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>'
    },
    masonry: {
        body: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="9"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="12" width="7" height="9"/>'
    },
    grid: {
        body: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>'
    },
    selection: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="4 2"/>'
    },
    square: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/>'
    },
    arrowLeft: {
        body: '<path d="M19 12H5M12 19l-7-7 7-7"/>'
    },
    arrowUp: {
        body: '<path d="M12 19V5M5 12l7-7 7 7"/>'
    },
    file: {
        body: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>'
    },
    clock: {
        body: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>'
    },
    camera: {
        body: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>'
    },
    mapPin: {
        body: '<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>'
    },
    dateNewest: {
        body: '<circle cx="9" cy="13" r="7"/><path d="M9 9.5V13l2.5 1.5"/><path d="M19 20V5M16 8l3-3 3 3"/>'
    },
    dateOldest: {
        body: '<circle cx="9" cy="11" r="7"/><path d="M9 7.5V11l2.5 1.5"/><path d="M19 4v15M16 16l3 3 3-3"/>'
    },
    alert: {
        body: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>'
    },
    monitor: {
        body: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>'
    },
    keyboard: {
        body: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M6 16h12"/>'
    },
    download: {
        body: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><path d="M12 15V3"/>'
    },
    upload: {
        body: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><path d="M12 3v12"/>'
    },
    refresh: {
        body: '<path d="M21 12a9 9 0 0 1-15.36 6.36L3 16"/><path d="M3 21v-5h5"/><path d="M3 12a9 9 0 0 1 15.36-6.36L21 8"/><path d="M21 3v5h-5"/>'
    },
    sun: {
        body: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>'
    },
    moon: {
        body: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'
    },
    palette: {
        body: '<circle cx="13.5" cy="6.5" r="1.5"/><circle cx="17.5" cy="10.5" r="1.5"/><circle cx="6.5" cy="12.5" r="1.5"/><circle cx="8.5" cy="7.5" r="1.5"/><path d="M12 2a10 10 0 0 0 0 20 2 2 0 0 0 2-2 2 2 0 0 1 2-2h2a4 4 0 0 0 4-4 10 10 0 0 0-10-10z"/>'
    },
    globe: {
        body: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>'
    },
    opacity: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" fill-opacity="0.35"/>'
    },
    wrench: {
        body: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'
    },
    window: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/>'
    },
    star: {
        body: '<path d="M12 3l2.9 5.9 6.6.9-4.8 4.6 1.2 6.5L12 17.8 6.1 20.9l1.2-6.5L2.5 9.8l6.6-.9z"/>'
    },
    starOff: {
        body: '<path d="M12 3l2.9 5.9 6.6.9-4.8 4.6 1.2 6.5L12 17.8 6.1 20.9l1.2-6.5L2.5 9.8l6.6-.9z"/><path d="M3 3l18 18"/>'
    },
    document: {
        body: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>'
    },
    frame: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><rect x="7" y="7" width="10" height="10" rx="1"/>'
    },
    scale: {
        body: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>'
    },
    package: {
        body: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><path d="M12 22.08V12"/>'
    },
    plus: {
        body: '<path d="M12 5v14M5 12h14"/>'
    },
    minus: {
        body: '<path d="M5 12h14"/>'
    },
    quickMask: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="12" cy="12" r="5" stroke-dasharray="2.5 2"/>'
    },
    close: {
        body: '<path d="M18 6L6 18M6 6l12 12"/>'
    },
    minimize: {
        body: '<path d="M4 12h16"/>'
    },
    sliders: {
        body: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>'
    },
    layers: {
        body: '<path d="M12 2l9 5-9 5-9-5z"/><path d="M3 12l9 5 9-5"/><path d="M3 17l9 5 9-5"/>'
    },
    cut: {
        body: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.12 15.88M14.47 14.48L20 20M8.12 8.12L12 12"/>'
    },
    paste: {
        body: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>'
    },
    selectAll: {
        body: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><rect x="8" y="8" width="8" height="8" rx="1"/>'
    },
    deselect: {
        body: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M9 9l6 6M15 9l-6 6"/>'
    },
    invertSelection: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 9h6v6H9z"/><path d="M3 9h6M15 3v6M15 15h6M9 15v6"/>'
    },
    fill: {
        body: '<path d="M11 7L6 2M19 12H2M8.5 4.5l2.15-2.15a1.2 1.2 0 0 1 1.7 0l7.3 7.3a1.2 1.2 0 0 1 0 1.7l-7.59 7.59a3.62 3.62 0 0 1-5.11 0l-3.89-3.89a3.62 3.62 0 0 1 0-5.11"/>'
    },
    stroke: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="4 3"/><rect x="7" y="7" width="10" height="10" rx="1"/>'
    },
    layerNew: {
        body: '<path d="M12 2l9 5-9 5-9-5z"/><path d="M3 12l9 5 9-5"/><path d="M18 20h4M20 18v4"/>'
    },
    adjustmentLayer: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M5.64 18.36A9 9 0 0 1 18.36 5.64z" fill="currentColor" stroke="none"/>'
    },
    link: {
        body: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'
    },
    smartObject: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M14 3v7h7"/><path d="M8 17l3-4 2 2 3-4"/>'
    },
    blendOptions: {
        body: '<circle cx="9" cy="12" r="6"/><circle cx="15" cy="12" r="6"/>'
    },
    fx: {
        body: '<path d="M7 20c1.6 0 2.2-1 2.5-2.6L11.6 6.6C11.9 5 12.6 4 14 4"/><path d="M7.5 10h6"/><path d="M14.5 13l5 6M19.5 13l-5 6"/>'
    },
    mask: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="12" cy="12" r="5" fill="currentColor" stroke="none"/>'
    },
    clip: {
        body: '<path d="M20 4h-7a4 4 0 0 0-4 4v12"/><path d="M5 16l4 4 4-4"/>'
    },
    layerMerge: {
        body: '<path d="M12 2l9 5-9 5-9-5z"/><path d="M12 15v7M9 19l3 3 3-3"/>'
    },
    projectFile: {
        body: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 11l-4 2 4 2 4-2z"/><path d="M8 16.5l4 2 4-2"/>'
    },
    pattern: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h6V3M9 15h6V9h6M15 21v-6M3 15h6v6"/>'
    },
    effects: {
        body: '<path d="M10 3l1.9 5.1L17 10l-5.1 1.9L10 17l-1.9-5.1L3 10l5.1-1.9z"/><path d="M18 14l.8 2.2L21 17l-2.2.8L18 20l-.8-2.2L15 17l2.2-.8z"/>'
    },
    magnet: {
        body: '<path d="M6 15l-4-4 6.75-6.77a7.79 7.79 0 0 1 11 11L13 22l-4-4 6.39-6.36a2.14 2.14 0 0 0-3-3L6 15"/><path d="M5 8l4 4M12 15l4 4"/>'
    },
    ruler: {
        body: '<path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0z"/><path d="M14.5 12.5l2-2M11.5 9.5l2-2M8.5 6.5l2-2M17.5 15.5l2-2"/>'
    },
    guides: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M15 3v18" stroke-dasharray="2 2"/>'
    },
    smartGuides: {
        body: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/><path d="M11 2v20M2 13h20" stroke-dasharray="2 2"/>'
    },
    toolAssistant: {
        body: '<path d="M5.5 18.5l13-13"/><rect x="2" y="18" width="4" height="4"/><rect x="18" y="2" width="4" height="4"/><path d="M4 12c0 4.4 3.6 8 8 8" stroke-dasharray="2 2"/>'
    },
    gridIsometric: {
        body: '<path d="M12 2v20M5 6v12M19 6v12M2 8l20 11.5M2 12.5l15 8.5M7 3l15 8.5M22 8L2 19.5M22 12.5L7 21M17 3L2 11.5"/>'
    },
    perspectiveGrid: {
        body: '<path d="M2 8h20"/><path d="M12 8L2 22M12 8l-4 14M12 8l4 14M12 8l10 14"/>'
    },
    mirrorView: {
        body: '<path d="M12 2v20" stroke-dasharray="2 2"/><path d="M9 6L3 18h6z"/><path d="M15 6l6 12h-6z"/>'
    },
    wrapAround: {
        body: '<rect x="8" y="8" width="8" height="8" rx="1"/><path d="M8 2v3M16 2v3M8 19v3M16 19v3M2 8h3M2 16h3M19 8h3M19 16h3"/>'
    },

    alignLeftEdges: {
        body: '<path d="M3 2v20"/><rect x="7" y="5" width="13" height="5" rx="1"/><rect x="7" y="14" width="8" height="5" rx="1"/>'
    },
    alignCentersX: {
        body: '<path d="M12 2v20"/><rect x="5" y="5" width="14" height="5" rx="1"/><rect x="8" y="14" width="8" height="5" rx="1"/>'
    },
    alignRightEdges: {
        body: '<path d="M21 2v20"/><rect x="4" y="5" width="13" height="5" rx="1"/><rect x="9" y="14" width="8" height="5" rx="1"/>'
    },
    alignTopEdges: {
        body: '<path d="M2 3h20"/><rect x="5" y="7" width="5" height="13" rx="1"/><rect x="14" y="7" width="5" height="8" rx="1"/>'
    },
    alignCentersY: {
        body: '<path d="M2 12h20"/><rect x="5" y="5" width="5" height="14" rx="1"/><rect x="14" y="8" width="5" height="8" rx="1"/>'
    },
    alignBottomEdges: {
        body: '<path d="M2 21h20"/><rect x="5" y="4" width="5" height="13" rx="1"/><rect x="14" y="9" width="5" height="8" rx="1"/>'
    },
    distributeCentersX: {
        body: '<rect x="2" y="7" width="4" height="10" rx="1"/><rect x="10" y="5" width="4" height="14" rx="1"/><rect x="18" y="8" width="4" height="8" rx="1"/><path d="M4 2v3M12 2v1M20 2v4M4 19v3M12 21v1M20 18v4"/>'
    },
    distributeCentersY: {
        body: '<rect x="7" y="2" width="10" height="4" rx="1"/><rect x="5" y="10" width="14" height="4" rx="1"/><rect x="8" y="18" width="8" height="4" rx="1"/><path d="M2 4h3M2 12h1M2 20h4M19 4h3M21 12h1M18 20h4"/>'
    },
    distributeSpaceX: {
        body: '<path d="M2 3v18M22 3v18"/><rect x="9" y="6" width="6" height="12" rx="1"/><path d="M4 12h3M17 12h3"/>'
    },
    distributeSpaceY: {
        body: '<path d="M3 2h18M3 22h18"/><rect x="6" y="9" width="12" height="6" rx="1"/><path d="M12 4v3M12 17v3"/>'
    },
    arrowDown: {
        body: '<path d="M12 5v14M19 12l-7 7-7-7"/>'
    },
    arrowToTop: {
        body: '<path d="M5 3h14"/><path d="M12 21V8M6 14l6-6 6 6"/>'
    },
    arrowToBottom: {
        body: '<path d="M5 21h14"/><path d="M12 3v13M6 10l6 6 6-6"/>'
    },

    adjustBrightness: {
        body: '<circle cx="12" cy="12" r="4"/><path d="M12 8a4 4 0 0 1 0 8z" fill="currentColor" stroke="none"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>'
    },
    adjustLevels: {
        body: '<path d="M5 16v-3M9 16V8M13 16V5M17 16v-6M21 16v-2"/><path d="M3 16h20"/><path d="M4 21l1.5-2.5L7 21zM17 21l1.5-2.5L20 21z"/>'
    },
    adjustCurves: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M6 18c5 0 7-12 12-12"/>'
    },
    adjustExposure: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 21L21 3"/><path d="M6 8.5h5M8.5 6v5M13 15.5h5"/>'
    },
    adjustVibrance: {
        body: '<path d="M3 4h18l-9 16z"/><path d="M8 4l4 8 4-8"/>'
    },
    adjustHueSaturation: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3v9l7.8 4.5M12 12l-7.8 4.5"/>'
    },
    adjustColorBalance: {
        body: '<path d="M16 16l3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1z"/><path d="M2 16l3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1z"/><path d="M7 21h10M12 3v18M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/>'
    },
    adjustBlackWhite: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M21 3L3 21h16a2 2 0 0 0 2-2z" fill="currentColor" stroke="none"/>'
    },
    adjustPhotoFilter: {
        body: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3"/>'
    },
    adjustChannelMixer: {
        body: '<circle cx="12" cy="8" r="5"/><circle cx="8" cy="15" r="5"/><circle cx="16" cy="15" r="5"/><path d="M12 13v8"/>'
    },
    adjustColorLookup: {
        body: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="M3.3 7L12 12l8.7-5M12 22V12"/>'
    },
    adjustPosterize: {
        body: '<path d="M3 20h5v-5h5v-5h5V5h3"/>'
    },
    adjustThreshold: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 3h7a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-7z" fill="currentColor" stroke="none"/>'
    },
    adjustGradientMap: {
        body: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M8 6v12M12 6v12M15 6v12M17.5 6v12"/>'
    },
    adjustSelectiveColor: {
        body: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1" fill="currentColor"/>'
    },
    adjustDesaturate: {
        body: '<path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/><path d="M4 4l16 16"/>'
    },
    filterMotionBlur: {
        body: '<circle cx="16" cy="12" r="5"/><path d="M2 8h7M4 12h7M2 16h7"/>'
    },
    filterMedian: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M15 3v18M3 9h18M3 15h18"/><rect x="9" y="9" width="6" height="6" fill="currentColor" stroke="none"/>'
    },
    filterNoise: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><g fill="currentColor" stroke="none"><circle cx="7.5" cy="7.5" r="1"/><circle cx="13" cy="6.5" r="1"/><circle cx="16.5" cy="10" r="1"/><circle cx="10" cy="11.5" r="1"/><circle cx="6.5" cy="15" r="1"/><circle cx="12.5" cy="16" r="1"/><circle cx="17" cy="16.5" r="1"/></g>'
    },
    filterPixelate: {
        body: '<path d="M3 3h6v6H3zM15 3h6v6h-6zM9 9h6v6H9zM3 15h6v6H3zM15 15h6v6h-6z"/>'
    },
    filterCameraRaw: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M14.31 8l5.74 9.94M9.69 8h11.48M7.38 12l5.74-9.94M9.69 16L3.95 6.06M14.31 16H2.83M16.62 12l-5.74 9.94"/>'
    },
    filterShadowsHighlights: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/><path d="M16 16V8M14 10l2-2 2 2"/>'
    },
    filterSurfaceBlur: {
        body: '<path d="M3 18c3-2 6 2 9 0s6 2 9 0"/><path d="M12 3c-2 3-4 5-4 7.5a4 4 0 0 0 8 0c0-2.5-2-4.5-4-7.5z"/>'
    },
    filterSmartSharpen: {
        body: '<path d="M10 4l7 17H3z"/><path d="M19 3v5M16.5 5.5h5"/>'
    },
    filterHighPass: {
        body: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M6 15l2-6 2 6 2-6 2 6 2-6 2 6"/>'
    },
    transformFree: {
        body: '<rect x="4" y="4" width="16" height="16" rx="1" stroke-dasharray="3 3"/><path d="M2 2h4M2 2v4M22 2h-4M22 2v4M2 22h4M2 22v-4M22 22h-4M22 22v-4"/>'
    },

    toolBgEraser: {
        body: '<path d="M8.12 8.12L12 12M20 4L8.12 15.88M4 6a2 2 0 1 0 4 0 2 2 0 0 0-4 0M4 18a2 2 0 1 0 4 0 2 2 0 0 0-4 0M14.8 14.8L20 20"/>'
    },
    toolBlur: {
        body: '<path d="M7 16.3c2.2 0 4-1.83 4-4.05 0-1.16-.57-2.26-1.71-3.19S7.29 6.75 7 5.3c-.29 1.45-1.14 2.84-2.29 3.76S3 11.1 3 12.25c0 2.22 1.8 4.05 4 4.05zM12.56 6.6A10.97 10.97 0 0 0 14 3.02c.5 2.5 2 4.9 4 6.5s3 3.5 3 5.5a6.98 6.98 0 0 1-11.91 4.97"/>'
    },
    toolBrush: {
        body: '<path d="M11 10l3 3M6.5 21A3.5 3.5 0 1 0 3 17.5a2.62 2.62 0 0 1-.71 1.79A1 1 0 0 0 3 21zM9.97 17.03L21.38 5.62a1 1 0 0 0-3-3L6.97 14.03"/>'
    },
    toolBurn: {
        body: '<path d="M20.98 12.49a9 9 0 1 1-9.47-9.47c.4-.02.62.46.4.8a6 6 0 0 0 8.27 8.27c.34-.22.82 0 .8.4"/>'
    },
    toolColorReplace: {
        body: '<path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z"/>'
    },
    toolCrop: {
        body: '<path d="M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2"/>'
    },
    toolDodge: {
        body: '<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41M8 12a4 4 0 1 0 8 0 4 4 0 0 0-8 0"/>'
    },
    toolEllipse: {
        body: '<path d="M10.1 2.18a10 10 0 0 1 3.8 0M13.9 21.82a10 10 0 0 1-3.8 0M17.6 3.72a10 10 0 0 1 2.7 2.7M2.18 13.9a10 10 0 0 1 0-3.8M20.28 17.6a10 10 0 0 1-2.7 2.7M21.82 10.1a10 10 0 0 1 0 3.8M3.72 6.39a10 10 0 0 1 2.7-2.69M6.39 20.28a10 10 0 0 1-2.69-2.7"/>'
    },
    toolEraser: {
        body: '<path d="M21 21H8a2 2 0 0 1-1.42-.59l-3.99-4a2 2 0 0 1 0-2.83l10-10a2 2 0 0 1 2.83 0l6 6a2 2 0 0 1 0 2.83L12.83 21M5.08 11.09l8.83 8.83"/>'
    },
    toolEyedropper: {
        body: '<path d="M12 9l-8.41 8.41A2 2 0 0 0 3 18.83v1.34a2 2 0 0 1-.59 1.41A2 2 0 0 1 3.83 21h1.34a2 2 0 0 0 1.41-.59L15 12M18 9l.4.4a1 1 0 1 1-3 3l-3.8-3.8a1 1 0 1 1 3-3l.4.4 3.4-3.4a1 1 0 1 1 3 3zM2 22l.41-.41"/>'
    },
    eyedropperAdd: {
        body: '<g transform="scale(0.8)"><path vector-effect="non-scaling-stroke" d="M12 9l-8.41 8.41A2 2 0 0 0 3 18.83v1.34a2 2 0 0 1-.59 1.41A2 2 0 0 1 3.83 21h1.34a2 2 0 0 0 1.41-.59L15 12M18 9l.4.4a1 1 0 1 1-3 3l-3.8-3.8a1 1 0 1 1 3-3l.4.4 3.4-3.4a1 1 0 1 1 3 3zM2 22l.41-.41"/></g><path d="M19 14.5v7M15.5 18h7"/>'
    },
    eyedropperSubtract: {
        body: '<g transform="scale(0.8)"><path vector-effect="non-scaling-stroke" d="M12 9l-8.41 8.41A2 2 0 0 0 3 18.83v1.34a2 2 0 0 1-.59 1.41A2 2 0 0 1 3.83 21h1.34a2 2 0 0 0 1.41-.59L15 12M18 9l.4.4a1 1 0 1 1-3 3l-3.8-3.8a1 1 0 1 1 3-3l.4.4 3.4-3.4a1 1 0 1 1 3 3zM2 22l.41-.41"/></g><path d="M15.5 18h7"/>'
    },
    toolFill: {
        body: '<path d="M11 7L6 2M18.99 12H2.04M21.15 18.38A3.34 3.34 0 0 1 20 16.5a3.3 3.3 0 0 1-1.15 1.88c-.57.46-.85 1.02-.85 1.6A2 2 0 0 0 20 22a2 2 0 0 0 2-2.03c0-.58-.28-1.13-.85-1.6M8.5 4.5l2.15-2.15a1.2 1.2 0 0 1 1.7 0l7.3 7.3a1.2 1.2 0 0 1 0 1.7l-7.59 7.59a3.62 3.62 0 0 1-5.11 0l-3.89-3.89a3.62 3.62 0 0 1 0-5.11L5.67 7.33"/>'
    },
    toolContentAwareMove: {
        body: '<rect x="2" y="2" width="10" height="10" rx="1" stroke-dasharray="2.5 2"/><rect x="12" y="12" width="10" height="10" rx="1"/><path d="M7 12v3a2 2 0 0 0 2 2h1M9 15l2 2-2 2"/>'
    },
    toolGradient: {
        body: '<path d="M3 3h18v18H3zM3 12h18"/>'
    },
    toolHand: {
        body: '<path d="M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.5V6a2 2 0 0 0-4 0v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>'
    },
    toolHealingBrush: {
        body: '<path d="M10 10.01h.01M10 14.01h.01M14 10.01h.01M14 14.01h.01M18 6v12M6 6v12M2 6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/>'
    },
    toolLasso: {
        body: '<path d="M3.7 14.47a10 8 0 1 1 3.12 2.37M7 22a5 5 0 0 1-2-4M3 16a2 2 0 1 0 4 0 2 2 0 0 0-4 0"/>'
    },
    toolMagneticLasso: {
        body: '<path d="M8.2 15.9a10 8 0 1 1 5.3.6M3 14v4a3 3 0 0 0 6 0v-4M3 16h2M7 16h2"/>'
    },
    toolMagicEraser: {
        body: '<path d="M11.02 2.81a1 1 0 0 1 1.97 0l1.05 5.56a2 2 0 0 0 1.59 1.59l5.56 1.05a1 1 0 0 1 0 1.97l-5.56 1.05a2 2 0 0 0-1.59 1.59l-1.05 5.56a1 1 0 0 1-1.97 0l-1.05-5.56a2 2 0 0 0-1.59-1.59l-5.56-1.05a1 1 0 0 1 0-1.97l5.56-1.05a2 2 0 0 0 1.59-1.59zM20 2v4M22 4h-4"/>'
    },
    toolMixBrush: {
        body: '<path d="M7 12a5 5 0 1 0 10 0 5 5 0 0 0-10 0M13 6a5 5 0 1 0 10 0 5 5 0 0 0-10 0"/>'
    },
    toolMove: {
        body: '<path d="M12 2v20 m3 -3-3 3-3-3 M2 12h20 m-3-3 3 3-3 3 m-10-14 3-3 3 3"/>'
    },
    toolPatch: {
        body: '<path d="M15.39 4.39a1 1 0 0 0 1.68-.47 2.5 2.5 0 1 1 3.01 3.01 1 1 0 0 0-.47 1.68l1.68 1.68a2.41 2.41 0 0 1 0 3.41L19.61 15.39a1 1 0 0 1-1.68-.47 2.5 2.5 0 1 0-3.01 3.01 1 1 0 0 1 .47 1.68l-1.68 1.68a2.41 2.41 0 0 1-3.41 0L8.61 19.61a1 1 0 0 0-1.68.47 2.5 2.5 0 1 1-3.01-3.01 1 1 0 0 0 .47-1.68l-1.68-1.68a2.41 2.41 0 0 1 0-3.41L4.39 8.61a1 1 0 0 1 1.68.47 2.5 2.5 0 1 0 3.01-3.01 1 1 0 0 1-.47-1.68l1.68-1.68a2.41 2.41 0 0 1 3.41 0z"/>'
    },
    toolPen: {
        body: '<path d="M3 21l3-1 12-12-2-2L4 18z"/><path d="M14 6l4 4"/><circle cx="19" cy="5" r="2"/>'
    },
    toolPencil: {
        body: '<path d="M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5zM15 5l4 4"/>'
    },
    toolPerspectiveCrop: {
        body: '<path d="M7 4h10l4 16H3z"/><path d="M10 4l-2 16M14 4l2 16"/>'
    },
    toolPolygonLasso: {
        body: '<path d="M15.7 21.29a1 1 0 0 1-1.41 0l-1.59-1.59a1 1 0 0 1 0-1.41l5.59-5.59a1 1 0 0 1 1.41 0l1.59 1.59a1 1 0 0 1 0 1.41zM18 13l-1.38-6.87a1 1 0 0 0-.75-.78L3.24 2.03a1 1 0 0 0-1.21 1.21L5.35 15.88a1 1 0 0 0 .78.75L13 18M2.3 2.3l7.29 7.29M9 11a2 2 0 1 0 4 0 2 2 0 0 0-4 0"/>'
    },
    toolQuickSelect: {
        body: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/>'
    },
    toolRect: {
        body: '<path d="M5 3a2 2 0 0 0-2 2M19 3a2 2 0 0 1 2 2M21 19a2 2 0 0 1-2 2M5 21a2 2 0 0 1-2-2M9 3h1M9 21h1M14 3h1M14 21h1M3 9v1M21 9v1M3 14v1M21 14v1"/>'
    },
    toolRemove: {
        body: '<path d="M3 18c2.5-2.5 4.5 1 7-1.5s3.5-5.5 6-3.5M18 3l.9 2.1L21 6l-2.1.9L18 9l-.9-2.1L15 6l2.1-.9zM7 6l.5 1L8.5 7.5 7.5 8 7 9l-.5-1-1-.5 1-.5z"/>'
    },
    toolSamplingBrush: {
        body: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M15.4 8.4a1.5 1.5 0 1 1 2.2 2.2l-4.3 4.3a2 2 0 0 1-.85.5l-2.2.65a.5.5 0 0 1-.62-.62l.65-2.2a2 2 0 0 1 .5-.85z"/>'
    },
    toolSelectionBrush: {
        body: '<path d="M14.62 17.9l-10.68-2.91M18.38 2.62a1 1 0 1 1 3 3L17.36 9.64a.5.5 0 0 0 0 .71l.94.94a2.41 2.41 0 0 1 0 3.41l-.94.94a.5.5 0 0 1-.71 0L8.35 7.35a.5.5 0 0 1 0-.71l.94-.94a2.41 2.41 0 0 1 3.41 0l.94.94a.5.5 0 0 0 .71 0z"/>'
    },
    toolShapeEllipse: {
        body: '<path d="M2 12a10 10 0 1 0 20 0 10 10 0 0 0-20 0"/>'
    },
    toolShapeLine: {
        body: '<path d="M5 12h14"/>'
    },
    toolShapePolygon: {
        body: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>'
    },
    toolShapeRect: {
        body: '<path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'
    },
    toolShapeStar: {
        body: '<path d="M11.52 2.3a.53.53 0 0 1 .95 0l2.31 4.68a2.12 2.12 0 0 0 1.6 1.16l5.16.76a.53.53 0 0 1 .3.9l-3.74 3.64a2.12 2.12 0 0 0-.61 1.88l.88 5.14a.53.53 0 0 1-.77.56l-4.62-2.43a2.12 2.12 0 0 0-1.97 0L6.4 21.01a.53.53 0 0 1-.77-.56l.88-5.14a2.12 2.12 0 0 0-.61-1.88L2.16 9.8a.53.53 0 0 1 .29-.9l5.17-.76a2.12 2.12 0 0 0 1.6-1.16z"/>'
    },
    toolShapeTriangle: {
        body: '<path d="M13.73 4a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3z"/>'
    },
    toolSharpen: {
        body: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>'
    },
    toolSmudge: {
        body: '<path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.5V6a2 2 0 0 0-4 0v8"/>'
    },
    toolLiquify: {
        body: '<path d="M3 7c3-3 6 3 9 0s6 3 9 0M3 12c3-3 6 3 9 0s6 3 9 0M3 17c3-3 6 3 9 0s6 3 9 0"/>'
    },
    toolSponge: {
        body: '<path d="M4 22h16M6 18V8a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v10M10 6V4M14 6V4M8 12h8M8 15h8"/>'
    },
    toolStamp: {
        body: '<path d="M14 13V8.5C14 7 15 7 15 5a3 3 0 0 0-6 0c0 2 1 2 1 3.5V13M20 15.5a2.5 2.5 0 0 0-2.5-2.5h-11A2.5 2.5 0 0 0 4 15.5V17a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1zM5 22h14"/>'
    },
    toolHistoryBrush: {
        body: '<path d="M6.5 21A3.5 3.5 0 1 0 3 17.5a2.62 2.62 0 0 1-.71 1.79A1 1 0 0 0 3 21zM9.97 17.03L17 10M12 3a8 8 0 0 1 8.5 8.5M12 3l2.5-1.5M12 3l1.5 2.5"/>'
    },
    snapshot: {
        body: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3"/>'
    },
    toolRedEye: {
        body: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/><path d="M19 3l2 2M21 3l-2 2"/>'
    },
    toolText: {
        body: '<path d="M12 4v16M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2M9 20h6"/>'
    },
    toolWand: {
        body: '<path d="M21.64 3.64l-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72M14 7l3 3M5 6v4M19 14v4M10 2v2M7 8H3M21 16h-4M11 3H9"/>'
    },
    toolZoom: {
        body: '<path d="M21 21l-4.34-4.34M3 11a8 8 0 1 0 16 0 8 8 0 0 0-16 0M11 8v6M8 11h6"/>'
    },
    correction: {
        body: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>'
    },
    color: {
        body: '<path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0L12 2.69z"/>'
    },
    history: {
        body: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M12 7v5l4 2"/>'
    },
    properties: {
        body: '<path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>'
    },
    channels: {
        body: '<circle cx="12" cy="8" r="5"/><circle cx="8" cy="15" r="5"/><circle cx="16" cy="15" r="5"/>'
    },
    library: {
        body: '<path d="M4 4v16M8 8v12M12 6v14M16 6l4 14"/>'
    },
    actions: {
        body: '<path d="M4 6h10M4 12h10M4 18h7"/><path d="M17 15l4 3-4 3z"/>'
    },
    record: {
        body: '<circle cx="12" cy="12" r="7"/>'
    },
    stop: {
        body: '<rect x="6" y="6" width="12" height="12" rx="1"/>'
    },
    dialogStep: {
        body: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18"/>'
    },
    // Blend modes: the silhouette selects the group, the mark is shared across all groups.
    blendNormal: {
        body: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="8" y="8" width="8" height="8" rx="1" fill="currentColor" stroke="none"/>'
    },
    blendDissolve: {
        body: '<rect x="4" y="4" width="16" height="16" rx="2"/><g fill="currentColor" stroke="none"><circle cx="8.5" cy="8.5" r="1.2"/><circle cx="14" cy="8" r="1.2"/><circle cx="11.5" cy="12.5" r="1.2"/><circle cx="16" cy="13" r="1.2"/><circle cx="8" cy="15.5" r="1.2"/><circle cx="13" cy="16.5" r="1.2"/></g>'
    },
    blendPassThrough: {
        body: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M12 7.5v9M9 13.5l3 3 3-3"/>'
    },
    blendBehind: {
        body: '<rect x="3" y="3" width="12" height="12" rx="1.5"/><path d="M15 9h4.5a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 9 19.5V15h6z" fill="currentColor" stroke="none"/>'
    },
    blendClear: {
        body: '<rect x="4" y="4" width="16" height="16" rx="2" stroke-dasharray="3 3"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/>'
    },
    blendDarken: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 0 18 0z" fill="currentColor" stroke="none"/>'
    },
    blendMultiply: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 0 18 0z" fill="currentColor" stroke="none"/><path d="M10.25 5.75l3.5 3.5M13.75 5.75l-3.5 3.5"/>'
    },
    blendColorBurn: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 0 18 0z" fill="currentColor" stroke="none"/><circle cx="12" cy="7.5" r="1.75"/>'
    },
    blendLinearBurn: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 0 18 0z" fill="currentColor" stroke="none"/><path d="M9.5 6.25h5M9.5 8.75h5"/>'
    },
    blendDarkerColor: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 0 18 0z" fill="currentColor" stroke="none"/><rect x="10.25" y="5.75" width="3.5" height="3.5" fill="currentColor" stroke="none"/>'
    },
    blendLighten: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 1 18 0z" fill="currentColor" stroke="none"/>'
    },
    blendScreen: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 1 18 0z" fill="currentColor" stroke="none"/><path d="M10.25 14.75l3.5 3.5M13.75 14.75l-3.5 3.5"/>'
    },
    blendColorDodge: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 1 18 0z" fill="currentColor" stroke="none"/><circle cx="12" cy="16.5" r="1.75"/>'
    },
    blendLinearDodge: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 1 18 0z" fill="currentColor" stroke="none"/><path d="M9.5 15.25h5M9.5 17.75h5"/>'
    },
    blendLighterColor: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M3 12a9 9 0 0 1 18 0z" fill="currentColor" stroke="none"/><rect x="10.25" y="14.75" width="3.5" height="3.5" fill="currentColor" stroke="none"/>'
    },
    blendOverlay: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/>'
    },
    blendSoftLight: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/><circle cx="16.5" cy="12" r="1.25" fill="currentColor" stroke="none"/>'
    },
    blendHardLight: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/><path d="M14.75 10.25l3.5 3.5M18.25 10.25l-3.5 3.5"/>'
    },
    blendVividLight: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/><circle cx="16.5" cy="12" r="1.75"/>'
    },
    blendLinearLight: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/><path d="M14.5 10.75h4M14.5 13.25h4"/>'
    },
    blendPinLight: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/><path d="M16.5 10v4M14.5 12h4"/>'
    },
    blendHardMix: {
        body: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/><rect x="14.75" y="10.25" width="3.5" height="3.5" fill="currentColor" stroke="none"/>'
    },
    blendDifference: {
        body: '<rect x="3" y="3" width="13" height="13" rx="1.5"/><rect x="8" y="8" width="13" height="13" rx="1.5"/><rect x="8" y="8" width="8" height="8" fill="currentColor" stroke="none"/>'
    },
    blendExclusion: {
        body: '<rect x="3" y="3" width="13" height="13" rx="1.5"/><rect x="8" y="8" width="13" height="13" rx="1.5"/><rect x="8" y="8" width="8" height="8" fill="currentColor" fill-opacity="0.4" stroke="none"/>'
    },
    blendSubtract: {
        body: '<rect x="3" y="3" width="13" height="13" rx="1.5"/><rect x="8" y="8" width="13" height="13" rx="1.5"/><path d="M10 12h4"/>'
    },
    blendDivide: {
        body: '<rect x="3" y="3" width="13" height="13" rx="1.5"/><rect x="8" y="8" width="13" height="13" rx="1.5"/><path d="M10 12h4"/><g fill="currentColor" stroke="none"><circle cx="12" cy="9.75" r="0.9"/><circle cx="12" cy="14.25" r="0.9"/></g>'
    },
    blendHue: {
        body: '<path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/><circle cx="12" cy="14" r="3"/>'
    },
    blendSaturation: {
        body: '<path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/><path d="M12 2.69L6.34 8.35A8 8 0 0 0 12 22z" fill="currentColor" stroke="none"/>'
    },
    blendColor: {
        body: '<path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z" fill="currentColor"/>'
    },
    blendLuminosity: {
        body: '<path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/><path d="M4 14a8 8 0 0 0 16 0z" fill="currentColor" stroke="none"/>'
    }
} as const satisfies Record<string, IconDef>;

export type IconName = keyof typeof icons;
