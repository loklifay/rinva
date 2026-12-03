export interface GpsCoords {
    latitude: number;
    longitude: number;
    altitude?: number;
}

export interface ExifData {
    cameraMake?: string;
    cameraModel?: string;
    dateTaken?: string;
    exposureTime?: string;
    fNumber?: string;
    iso?: number;
    focalLength?: string;
    flash?: string;
    orientation?: number;
    width?: number;
    height?: number;
    software?: string;
    artist?: string;
    copyright?: string;
    description?: string;
    gps?: GpsCoords;
}

/** Description, author and copyright are edited as XMP labels and mirrored into EXIF. */
export interface ExifWriteData {
    /** Absent keeps the date. Removal also takes `DateTime` and the XMP dates off. */
    dateTaken?: { op: 'set'; value: string } | { op: 'remove' };
    /** Absent keeps the coordinates. Setting them without an altitude removes the stored one. */
    gps?: { op: 'set'; value: GpsCoords } | { op: 'remove' };
}

export interface BasicExifInfo {
    camera?: string;
    date?: string;
    /** Displayed frame size after EXIF orientation, `null` when the header does not tell it. */
    dimensions: { width: number; height: number } | null;
    iso?: number;
    exposure?: string;
    aperture?: string;
    focalLength?: string;
    gps?: GpsCoords;
}
