import * as Minio from 'minio';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const paramsPath = path.join(__dirname, '../configs/params.json');
const params = JSON.parse(fs.readFileSync(paramsPath, 'utf8'));

// -------------------------------------------------
// MinIO client configuration
// -------------------------------------------------
export const minioClient = new Minio.Client({
    endPoint: params.minio_endpoint || '127.0.0.1',
    port: parseInt(params.minio_port) || 9000,
    useSSL: params.minio_use_ssl || false,
    accessKey: params.minio_access_key || 'benjamkapa',
    secretKey: params.minio_secret_key || 'fortjesus@G2026!'
});

export const bucketName = params.minio_bucket_name || 'hlynk-uploads';

/**
 * Initialize storage by ensuring bucket exists and is public
 */
export const initStorage = async () => {
    try {
        const exists = await minioClient.bucketExists(bucketName);
        if (!exists) {
            await minioClient.makeBucket(bucketName, 'us-east-1');
            console.log(`🪣 Storage: MinIO bucket '${bucketName}' created.`);
        } else {
            // console.log(`🪣  Storage: MinIO connection verified (using bucket '${bucketName}').`);
        }

        const policy = {
            Version: "2012-10-17",
            Statement: [
                {
                    Action: ["s3:GetObject"],
                    Effect: "Allow",
                    Principal: "*",
                    Resource: [`arn:aws:s3:::${bucketName}/*`]
                }
            ]
        };
        await minioClient.setBucketPolicy(bucketName, JSON.stringify(policy));
        // console.log(`📢 Storage: MinIO permissions strictly set to Public Read.`);
    } catch (err) {
        console.error("🔴 Storage: MinIO Initialization failed!", err.message);
    }
};

export const buildPublicStorageUrl = (objectKey, baseUrlOverride) => {
    const baseUrl = (baseUrlOverride || params.backend_url || 'https://api.hlynk.co.ke').replace(/\/$/, '');
    const cleanKey = String(objectKey || '').replace(/^\/+/, '');
    const encodedKey = cleanKey.split('/').map(seg => encodeURIComponent(seg)).join('/');
    return `${baseUrl}/api/v1/storage/${bucketName}/${encodedKey}`;
};

/**
 * Upload a file to MinIO
 * @param {Object} file - The file object from express-fileupload
 * @param {String} folder - Subfolder (e.g., 'avatars', 'products')
 * @param {Object} metadata - Optional attribution metadata ({ tenantId, ownerName })
 * @returns {String} - The public URL of the uploaded file
 */
export const uploadFile = async (file, folder = 'general', metadata = {}) => {
    // Determine if the uploaded file is an image and compress it using sharp
    let buffer = file.data;
    let size = file.size;
    let mimeType = file.mimetype || 'application/octet-stream';

    if (mimeType.startsWith('image/')) {
        try {
            // Choose output format based on input mime type
            const isPng = mimeType.includes('png');
            const format = isPng ? 'png' : 'jpeg';
            const compressed = await sharp(file.data)
                .rotate()
                .resize({ width: 1200, withoutEnlargement: true })
                .toFormat(format, { quality: 80, progressive: true })
                .toBuffer();
            buffer = compressed;
            size = compressed.length;
            mimeType = isPng ? 'image/png' : 'image/jpeg';
            console.debug(`📦 Storage: Compressed image from ${file.size} to ${size} bytes (${format}).`);
        } catch (err) {
            console.warn('⚠️ Storage: Image compression failed, uploading original file.', err.message);
        }
    }

    const cleanFolder = String(folder || 'general')
        .replace(/^\/+|\/+$/g, '')
        .replace(/\.\./g, '') || 'general';
    const safeName = (file.name || 'file').replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '_');
    const fileName = `${cleanFolder}/${Date.now()}-${safeName}`;

    const putHeaders = {
        'Content-Type': mimeType
    };
    if (metadata?.tenantId) putHeaders['x-amz-meta-tenant-id'] = String(metadata.tenantId);
    if (metadata?.ownerName) putHeaders['x-amz-meta-owner-name'] = String(metadata.ownerName).slice(0, 120);

    await minioClient.putObject(bucketName, fileName, buffer, size, putHeaders);

    // Construct secure public URL via our backend proxy
    return buildPublicStorageUrl(fileName);
};

/**
 * Delete a file from MinIO
 * @param {String} fileUrl - The full public URL of the file
 */
export const deleteFile = async (fileUrl) => {
    try {
        const urlObj = new URL(fileUrl);
        const prefix = `/${bucketName}/`;
        if (urlObj.pathname.startsWith(prefix)) {
            const objectName = urlObj.pathname.slice(prefix.length);
            await minioClient.removeObject(bucketName, objectName);
        }
    } catch (err) {
        console.warn("⚠️ Storage: MinIO Deletion failed or file not found.", err.message);
    }
};

export default { uploadFile, deleteFile, initStorage };
