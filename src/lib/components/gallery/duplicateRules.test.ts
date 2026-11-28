import { describe, it, expect } from 'vitest';
import { foldersInGroups, markAllButByDate, markInFolders } from './duplicateRules';

function image(path: string, modified: number, isBest = false) {
    return { path, modified, isBest };
}

const groups = [
    {
        images: [
            image('D:\\photos\\a.jpg', 100, true),
            image('D:\\backup\\a.jpg', 300),
            image('E:\\old\\a.jpg', 50)
        ]
    },
    {
        images: [image('D:\\backup\\b.jpg', 10, true), image('D:\\Backup\\b (2).jpg', 20)]
    }
];

describe('keep the newest or the oldest copy', () => {
    it('the newest is kept, the others are marked', () => {
        expect([...markAllButByDate(groups, 'newest')].sort()).toEqual([
            'D:\\backup\\b.jpg',
            'D:\\photos\\a.jpg',
            'E:\\old\\a.jpg'
        ]);
    });

    it('the oldest is kept, the others are marked', () => {
        expect([...markAllButByDate(groups, 'oldest')].sort()).toEqual([
            'D:\\Backup\\b (2).jpg',
            'D:\\backup\\a.jpg',
            'D:\\photos\\a.jpg'
        ]);
    });

    it('on equal times the copy the window suggested keeping is kept', () => {
        const tie = [{ images: [image('x\\1.jpg', 5), image('x\\2.jpg', 5, true)] }];

        expect([...markAllButByDate(tie, 'newest')]).toEqual(['x\\1.jpg']);
    });
});

describe('marking by folder', () => {
    it('folders are collected case-insensitively and count copies', () => {
        expect(foldersInGroups(groups)).toEqual([
            { folder: 'D:\\backup', count: 3 },
            { folder: 'D:\\photos', count: 1 },
            { folder: 'E:\\old', count: 1 }
        ]);
    });

    it('copies from the selected folders are marked', () => {
        const { marked, spared } = markInFolders(groups.slice(0, 1), ['D:\\backup', 'E:\\old']);

        expect([...marked].sort()).toEqual(['D:\\backup\\a.jpg', 'E:\\old\\a.jpg']);
        expect(spared).toBe(0);
    });

    it('one copy is kept in a group lying entirely in the selected folders', () => {
        const { marked, spared } = markInFolders(groups, ['d:/backup']);

        expect([...marked].sort()).toEqual(['D:\\Backup\\b (2).jpg', 'D:\\backup\\a.jpg']);
        expect(spared).toBe(1);
    });
});
