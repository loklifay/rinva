import { describe, it, expect } from 'vitest';
import {
    displayNameOf,
    fileNameOf,
    fileUriOf,
    folderOf,
    isBareFileName,
    joinPath,
    pathKey,
    samePath,
    splitExtension,
    withFileName
} from './paths';

describe('fileNameOf / withFileName', () => {
    it('takes the tail after the last separator of either kind', () => {
        expect(fileNameOf('D:\\Photos\\a.jpg')).toBe('a.jpg');
        expect(fileNameOf('D:/Photos\\sub/a.jpg')).toBe('a.jpg');
        expect(fileNameOf('\\\\server\\share\\a.jpg')).toBe('a.jpg');
        expect(fileNameOf('a.jpg')).toBe('a.jpg');
    });

    it('a root and a path with a trailing separator have an empty tail', () => {
        expect(fileNameOf('C:\\')).toBe('');
        expect(fileNameOf('D:\\Photos\\')).toBe('');
    });

    it('replaces only the name, keeping the folder and its separators', () => {
        expect(withFileName('D:\\Photos\\a.jpg', 'b.jpg')).toBe('D:\\Photos\\b.jpg');
        expect(withFileName('D:/Photos\\a.jpg', 'b.jpg')).toBe('D:/Photos\\b.jpg');
        expect(withFileName('C:\\a.jpg', 'b.jpg')).toBe('C:\\b.jpg');
        expect(withFileName('a.jpg', 'b.jpg')).toBe('b.jpg');
    });

    it('a typed path is not a name', () => {
        expect(isBareFileName('b.jpg')).toBe(true);
        expect(isBareFileName('sub\\b.jpg')).toBe(false);
        expect(isBareFileName('sub/b.jpg')).toBe(false);
    });
});

describe('splitExtension', () => {
    it('splits the extension at the last dot of the name, preserving case', () => {
        expect(splitExtension('D:\\Фото\\кот.в.мешке.JPG')).toEqual({
            stem: 'кот.в.мешке',
            extension: 'JPG'
        });
        expect(splitExtension('\\\\server\\share.v2\\a.png')).toEqual({
            stem: 'a',
            extension: 'png'
        });
    });

    it('a hidden name, a name without a dot and a name ending in a dot have no extension', () => {
        expect(splitExtension('/home/user/.hidden')).toEqual({ stem: '.hidden', extension: '' });
        expect(splitExtension('D:\\Photos.d\\README')).toEqual({ stem: 'README', extension: '' });
        expect(splitExtension('D:\\a.')).toEqual({ stem: 'a', extension: '' });
    });
});

describe('joinPath', () => {
    it('the name is joined to the folder with exactly one separator', () => {
        expect(joinPath('D:\\dst', 'a.jpg')).toBe('D:\\dst\\a.jpg');
        expect(joinPath('D:\\', 'a.jpg')).toBe('D:\\a.jpg');
        expect(joinPath('C:/photos', 'a.jpg')).toBe('C:/photos/a.jpg');
        expect(joinPath('C:/photos/', 'a.jpg')).toBe('C:/photos/a.jpg');
    });

    it('with mixed separators picks the backslash', () => {
        expect(joinPath('C:/photos\\2026', 'a.jpg')).toBe('C:/photos\\2026\\a.jpg');
        expect(joinPath('\\\\server\\share', 'a.jpg')).toBe('\\\\server\\share\\a.jpg');
    });
});

describe('folderOf', () => {
    it('strips the name together with the separator', () => {
        expect(folderOf('D:\\Photos\\a.jpg')).toBe('D:\\Photos');
        expect(folderOf('D:/Photos\\sub/a.jpg')).toBe('D:/Photos\\sub');
        expect(folderOf('\\\\server\\share\\a.jpg')).toBe('\\\\server\\share');
    });

    it('a file at the drive root has the drive letter as its folder', () => {
        expect(folderOf('C:\\a.jpg')).toBe('C:');
    });

    it('a path without a separator has no folder', () => {
        expect(folderOf('a.jpg')).toBe('');
    });
});

describe('displayNameOf', () => {
    it('takes the last segment with either separator', () => {
        expect(displayNameOf('D:\\Photos\\2026\\Crimea')).toBe('Crimea');
        expect(displayNameOf('/home/user/photos')).toBe('photos');
        expect(displayNameOf('C:/Users/user/Pictures/')).toBe('Pictures');
        expect(displayNameOf('\\\\server\\share')).toBe('share');
    });

    it('a drive root returns itself, not an empty string', () => {
        expect(displayNameOf('D:\\')).toBe('D:');
        expect(displayNameOf('/')).toBe('/');
    });
});

describe('fileUriOf', () => {
    it('keeps the drive letter and converts separators to forward slashes', () => {
        expect(fileUriOf('D:\\Photos\\a.jpg')).toBe('file:///D:/Photos/a.jpg');
        expect(fileUriOf('D:/Photos\\a.jpg')).toBe('file:///D:/Photos/a.jpg');
    });

    it('escapes characters that a URI would read as a fragment or query', () => {
        expect(fileUriOf('D:\\My Photos\\#1 100%?.jpg')).toBe(
            'file:///D:/My%20Photos/%231%20100%25%3F.jpg'
        );
        expect(fileUriOf('D:\\Фото\\a.jpg')).toBe('file:///D:/%D0%A4%D0%BE%D1%82%D0%BE/a.jpg');
    });

    it('a network path puts the server in the host part', () => {
        expect(fileUriOf('\\\\server\\share\\a.jpg')).toBe('file://server/share/a.jpg');
    });

    it('a verbatim prefix is dropped before the path is split', () => {
        expect(fileUriOf('\\\\?\\C:\\Photos\\a.jpg')).toBe('file:///C:/Photos/a.jpg');
        expect(fileUriOf('\\\\?\\UNC\\srv\\share\\a.jpg')).toBe('file://srv/share/a.jpg');
    });
});

describe('pathKey / samePath', () => {
    it('ignores case, separator kind and a trailing separator', () => {
        expect(samePath('D:\\Photos', 'd:/photos/')).toBe(true);
        expect(samePath('C:\\', 'c:')).toBe(true);
        expect(samePath('\\\\Server\\Share\\', '//server/share')).toBe(true);
        expect(samePath('D:\\Photos\\a.jpg', 'D:\\Photos\\b.jpg')).toBe(false);
    });

    it('a root made only of separators does not equal an empty path', () => {
        expect(pathKey('/')).toBe('\\');
        expect(pathKey('\\\\')).toBe('\\');
        expect(pathKey('')).toBe('');
    });
});
