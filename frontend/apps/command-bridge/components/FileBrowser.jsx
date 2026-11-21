import React, { useState, useEffect } from 'react';
import { 
  Folder, File, ChevronRight, HardDrive, 
  ArrowUp, Home, Search, RefreshCw,
  FileText, Image, Music, Video, Code
} from 'lucide-react';
import { readDirectory } from './directoryListing.js';

const FileIcon = ({ name, isDir }) => {
  if (isDir) return <Folder className="w-5 h-5 text-amber-400" />;
  
  const ext = name.split('.').pop().toLowerCase();
  switch (ext) {
    case 'jpg':
    case 'png':
    case 'gif':
    case 'svg':
      return <Image className="w-5 h-5 text-purple-400" />;
    case 'mp3':
    case 'wav':
    case 'ogg':
      return <Music className="w-5 h-5 text-pink-400" />;
    case 'mp4':
    case 'webm':
      return <Video className="w-5 h-5 text-red-400" />;
    case 'js':
    case 'jsx':
    case 'ts':
    case 'tsx':
    case 'json':
    case 'html':
    case 'css':
      return <Code className="w-5 h-5 text-blue-400" />;
    case 'md':
    case 'txt':
      return <FileText className="w-5 h-5 text-zinc-400" />;
    default:
      return <File className="w-5 h-5 text-zinc-500" />;
  }
};

const FileBrowser = () => {
  const [currentPath, setCurrentPath] = useState('./'); // Start at root
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [history, setHistory] = useState(['./']);

  const [listingError, setListingError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setListingError(false);
    setItems([]);
    readDirectory(currentPath, controller.signal).then(files => {
      if (!controller.signal.aborted) setItems(files);
    }).catch(() => {
      if (!controller.signal.aborted) setListingError(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [currentPath, refresh]);

  const handleNavigate = (name) => {
    const newPath = currentPath.endsWith('/') ? `${currentPath}${name}` : `${currentPath}/${name}`;
    setHistory([...history, newPath]);
    setCurrentPath(newPath);
  };

  const handleUp = () => {
    if (currentPath === './') return;
    const parts = currentPath.split('/');
    parts.pop(); // remove last
    // if it was empty due to trailing slash
    if (parts.length === 0 || (parts.length === 1 && parts[0] === '.')) {
        setCurrentPath('./');
    } else {
        setCurrentPath(parts.join('/'));
    }
  };

  const filteredItems = items.filter(i => i.name.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="h-full flex flex-col bg-[#09090b]">
      {/* Header */}
      <div className="p-4 border-b border-white/5 flex items-center justify-between bg-[#151518]/50">
        <div className="flex items-center space-x-4 flex-1">
            <div className="flex items-center space-x-2 text-zinc-400">
                <HardDrive className="w-5 h-5" />
                <span className="font-bold text-sm">SOMA_MEM</span>
            </div>
            
            {/* Breadcrumbs */}
            <div className="flex items-center space-x-1 bg-black/30 px-3 py-1.5 rounded-lg border border-white/5 text-xs font-mono text-zinc-300 flex-1 overflow-hidden">
                <span className="text-zinc-500">$</span>
                <span className="truncate">{currentPath}</span>
            </div>
        </div>

        <div className="flex items-center space-x-2 ml-4">
            <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input 
                    type="text" 
                    placeholder="Filter..." 
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="bg-black/30 border border-white/10 rounded-lg pl-9 pr-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500/50 w-48"
                />
            </div>
            <button onClick={() => setRefresh(n => n + 1)} title="Refresh directory" aria-label="Refresh directory" className="p-2 hover:bg-white/10 rounded-lg transition-colors">
                <RefreshCw className={`w-4 h-4 text-zinc-400 ${loading ? 'animate-spin' : ''}`} />
            </button>
        </div>
      </div>

      {/* File List */}
      <div className="flex-1 overflow-y-auto custom-scrollbar p-4">
        {currentPath !== './' && (
            <div 
                onClick={handleUp}
                className="flex items-center p-2 hover:bg-white/5 rounded-lg cursor-pointer group mb-1"
            >
                <div className="w-8 flex justify-center"><ArrowUp className="w-4 h-4 text-zinc-500 group-hover:text-zinc-300" /></div>
                <span className="text-sm text-zinc-500 font-mono group-hover:text-zinc-300">..</span>
            </div>
        )}

        {filteredItems.map((item, idx) => (
            <div 
                key={idx}
                onClick={() => item.isDirectory ? handleNavigate(item.name) : null}
                className={`flex items-center justify-between p-2 rounded-lg cursor-pointer group transition-colors ${
                    item.isDirectory ? 'hover:bg-amber-500/5 hover:border-amber-500/20 border border-transparent' : 'hover:bg-white/5 border border-transparent'
                }`}
            >
                <div className="flex items-center space-x-3 overflow-hidden">
                    <div className="w-8 flex justify-center">
                        <FileIcon name={item.name} isDir={item.isDirectory} />
                    </div>
                    <span className={`text-sm font-medium truncate ${item.isDirectory ? 'text-amber-100' : 'text-zinc-300'}`}>
                        {item.name}
                    </span>
                </div>
                
                <div className="flex items-center space-x-4 text-xs text-zinc-500 font-mono">
                    <span>{item.isDirectory || !Number.isFinite(item.size) ? '-' : (item.size > 1024 ? `${(item.size/1024).toFixed(1)} KB` : `${item.size} B`)}</span>
                    {item.modifiedAt && Number.isFinite(Date.parse(item.modifiedAt)) && (
                        <span>{new Date(item.modifiedAt).toLocaleDateString()}</span>
                    )}
                </div>
            </div>
        ))}
        
        {listingError && <div role="alert">Directory listing unavailable.</div>}
        {filteredItems.length === 0 && !loading && !listingError && (
            <div className="text-center py-12 text-zinc-600 text-xs italic">
                {search ? 'No matching files.' : 'This directory is empty.'}
            </div>
        )}
      </div>
      
      {/* Footer Status */}
      <div className="px-4 py-2 border-t border-white/5 bg-[#151518] text-[10px] text-zinc-500 flex justify-between">
          <span>{listingError || loading ? 'Object count unavailable' : `Total Objects: ${items.length}`}</span>
      </div>
    </div>
  );
};

export default FileBrowser;
