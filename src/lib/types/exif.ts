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
    dateTaken?: string;
    gps?: GpsCoords;
}

export interface BasicExifInfo {
    camera?: string;
    date?: string;
    dimensions: string;
    iso?: number;
    exposure?: string;
    aperture?: string;
    focalLength?: string;
    gps?: GpsCoords;
}
