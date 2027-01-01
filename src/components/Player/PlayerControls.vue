<template>
  <!-- Mobile Layout -->
  <div data-song-swipe data-phone-bar class="shrink-0 bg-light-card dark:bg-spotify-dark border-t border-light-border dark:border-spotify-light sm:hidden z-40">
    <!-- Current Song Info - Mobile -->
    <div v-if="currentSong" class="flex items-center px-2 py-1.5 border-b border-light-border dark:border-spotify-light h-12">
      <div class="w-8 h-8 bg-light-border dark:bg-spotify-light rounded mr-2 overflow-hidden flex-shrink-0">
        <SongCover :song-id="currentSong.id" :alt="currentSong.title" />
      </div>
      <div class="flex-1 min-w-0">
        <p class="text-xs font-medium text-light-text-primary dark:text-white truncate">{{ currentSong.title }} (#{{ currentSong.id }})</p>
        <p class="text-xs text-light-text-secondary dark:text-gray-400 truncate">{{ cast.device ? $t('cast.playingOn', { device: cast.device.name }) : $t('player.currentlyPlaying') }} • {{ formattedTotalPlaytime }} • {{ $t('player.sessionTime') }} {{ formattedSessionPlaytime }}</p>
      </div>
      <button
        @click="toggleFavorite"
        class="ml-1 p-2 rounded hover:bg-spotify-light transition-colors duration-200"
        :aria-label="$t('navigation.favorites')"
      >
        <HeartIcon
          :class="[
            'w-5 h-5',
            currentSong.isFavorite ? 'text-spotify-green fill-current' : 'text-gray-400'
          ]" 
        />
      </button>
      <CastButton compact />
    </div>
    
    <!-- Progress Bar - Mobile -->
    <div class="flex items-center px-3 py-1 space-x-2">
      <span class="text-xs text-light-text-secondary dark:text-gray-400 w-8 text-right tabular-nums">
        {{ formattedCurrentTime }}
      </span>
      <div class="flex-1">
        <ProgressBar
          :progress="progress"
          @seek="handleSeek"
        />
      </div>
      <span class="text-xs text-light-text-secondary dark:text-gray-400 w-8 tabular-nums">
        {{ formattedDuration }}
      </span>
    </div>

    <!-- Player Controls - Mobile -->
    <div class="flex items-center justify-center gap-4 h-11">
      <button
        @click="toggleShuffle"
        :aria-label="$t('player.shuffle')"
        :class="[
          'p-2 rounded-full transition-colors duration-200',
          shuffle ? 'text-spotify-green' : 'text-gray-400'
        ]"
      >
        <ArrowsUpDownIcon class="w-5 h-5" />
      </button>

      <button
        @click="previousSong"
        :aria-label="$t('player.previous')"
        :disabled="!canPlayPrevious"
        class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200 disabled:opacity-50"
      >
        <BackwardIcon class="w-5 h-5" />
      </button>
      
      <button 
        @click="togglePlay"
        :aria-label="isPlaying ? $t('player.pause') : $t('player.play')"
        class="w-10 h-10 shrink-0 bg-white rounded-full flex items-center justify-center hover:scale-105 transition-transform duration-200"
      >
        <PlayIcon v-if="!isPlaying" class="w-5 h-5 text-black ml-0.5" />
        <PauseIcon v-else class="w-5 h-5 text-black" />
      </button>

      <button
        @click="nextSong"
        :aria-label="$t('player.next')"
        :disabled="!canPlayNext"
        class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200 disabled:opacity-50"
      >
        <ForwardIcon class="w-5 h-5" />
      </button>
      
      <button
        @click="toggleRepeat"
        :aria-label="$t('player.repeat')"
        :class="[
          'p-2 rounded-full transition-colors duration-200 relative',
          repeat !== 'none' ? 'text-spotify-green' : 'text-gray-400'
        ]"
      >
        <ArrowPathIcon class="w-5 h-5" />
        <span v-if="repeat === 'one'" class="absolute -mt-1 -ml-1 text-xs">1</span>
      </button>
    </div>

    <!-- Actions - Mobile. They share the width, so every one fits and is as easy to hit as it can be. -->
    <div class="flex items-stretch h-9 px-2">
      <button
        @click="toggleKaraoke"
        :disabled="!karaokeAvailable"
        :class="[
          'flex-1 flex items-center justify-center transition-colors duration-200',
          karaokeMode && karaokeAvailable ? 'text-spotify-green' : 'text-gray-400 hover:text-white',
          !karaokeAvailable ? 'opacity-40 cursor-not-allowed' : ''
        ]"
        :title="karaokeAvailable ? $t('player.karaoke') : $t('player.karaokeUnavailable')"
      >
        <MicrophoneIcon class="w-5 h-5" />
      </button>

      <button
        @click="$emit('toggle-lyrics')"
        :aria-label="$t('player.toggleLyrics')"
        class="flex-1 flex items-center justify-center text-gray-400 hover:text-white transition-colors duration-200"
      >
        <DocumentTextIcon class="w-5 h-5" />
      </button>

      <button
        @click="openAddToPlaylistModal"
        :aria-label="$t('playlist.addToPlaylist')"
        class="flex-1 flex items-center justify-center text-gray-400 hover:text-white transition-colors duration-200"
        :disabled="!currentSong"
      >
        <PlusIcon class="w-5 h-5" />
      </button>
      
      <button
        @click="shareSong"
        class="flex-1 flex items-center justify-center text-gray-400 hover:text-white transition-colors duration-200"
        :disabled="!currentSong"
        title="Share Song"
      >
        <ShareIcon class="w-5 h-5" />
      </button>

      <div class="relative flex-1 sleep-timer-container">
        <button
          @click="showSleepTimerMenu = !showSleepTimerMenu"
          :class="[
            'w-full h-full flex items-center justify-center transition-colors duration-200',
            isSleepTimerActive ? 'text-spotify-green' : 'text-gray-400 hover:text-white'
          ]"
          :title="$t('player.sleepTimer')"
        >
          <span class="relative">
            <ClockIcon class="w-5 h-5" />
            <span v-if="isSleepTimerActive" class="absolute -top-0.5 -right-0.5 w-2 h-2 bg-spotify-green rounded-full"></span>
          </span>
        </button>
        
        <!-- Sleep Timer Menu -->
        <div
          v-if="showSleepTimerMenu"
          class="absolute bottom-full right-0 mb-2 bg-light-card dark:bg-spotify-dark border border-light-border dark:border-spotify-light rounded-lg shadow-lg py-1 min-w-[120px] z-50"
        >
          <button 
            @click="setSleepTimer(0)"
            :class="[
              'w-full px-3 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 0 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimerOff') }}
          </button>
          <button
            @click="setSleepTimer(30)"
            :class="[
              'w-full px-3 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 30 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimer30') }}
          </button>
          <button
            @click="setSleepTimer(60)"
            :class="[
              'w-full px-3 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 60 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimer60') }}
          </button>
          <button
            @click="setSleepTimer(90)"
            :class="[
              'w-full px-3 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 90 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimer90') }}
          </button>
          <button
            @click="setSleepTimer(120)"
            :class="[
              'w-full px-3 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 120 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimer120') }}
          </button>
          <div v-if="isSleepTimerActive" class="border-t border-light-border dark:border-spotify-light mt-1 pt-1">
            <div class="px-3 py-2 text-xs text-spotify-green">
              {{ $t('player.sleepTimerActive', { time: formattedSleepTimer }) }}
            </div>
          </div>
        </div>
      </div>

      <div class="relative flex-1 song-range-container">
        <button
          @click="showSongRangeMenu = !showSongRangeMenu"
          :class="[
            'w-full h-full flex items-center justify-center transition-colors duration-200',
            isSongRangeActive ? 'text-spotify-green' : 'text-gray-400 hover:text-white'
          ]"
          :title="$t('player.songRange')"
        >
          <span class="relative">
            <AdjustmentsHorizontalIcon class="w-5 h-5" />
            <span v-if="isSongRangeActive" class="absolute -top-0.5 -right-0.5 w-2 h-2 bg-spotify-green rounded-full"></span>
          </span>
        </button>

        <div
          v-if="showSongRangeMenu"
          class="absolute bottom-full right-0 mb-2 bg-light-card dark:bg-spotify-dark border border-light-border dark:border-spotify-light rounded-lg shadow-lg p-3 min-w-[180px] z-50"
        >
          <h4 class="text-sm font-medium text-light-text-primary dark:text-white mb-2">{{ $t('player.songRange') }}</h4>
          <div class="flex items-center space-x-2 mb-2">
            <input
              v-model.number="rangeFromInput"
              type="number"
              min="1"
              :placeholder="$t('player.songRangeFrom')"
              class="w-20 px-2 py-1 bg-white/10 rounded text-xs border border-white/20 focus:border-spotify-green text-light-text-primary dark:text-white"
            />
            <span class="text-xs text-gray-400">-</span>
            <input
              v-model.number="rangeToInput"
              type="number"
              min="1"
              :placeholder="$t('player.songRangeTo')"
              class="w-20 px-2 py-1 bg-white/10 rounded text-xs border border-white/20 focus:border-spotify-green text-light-text-primary dark:text-white"
            />
          </div>
          <div class="flex items-center space-x-2">
            <button
              @click="saveSongRange"
              class="flex-1 px-2 py-1 bg-spotify-green text-black text-xs font-medium rounded hover:bg-spotify-green/80 transition-colors"
            >
              {{ $t('player.songRangeSave') }}
            </button>
            <button
              @click="clearSongRange"
              class="flex-1 px-2 py-1 bg-white/10 text-light-text-primary dark:text-white text-xs rounded hover:bg-white/20 transition-colors"
            >
              {{ $t('player.songRangeClear') }}
            </button>
          </div>
          <div v-if="isSongRangeActive" class="mt-2 text-xs text-spotify-green">
            {{ $t('player.songRangeActive', { min: songRangeMin, max: songRangeMax }) }}
          </div>
        </div>
      </div>

      <button
        @click="$emit('toggle-visualizer')"
        :disabled="playerStore.casting"
        class="flex-1 flex items-center justify-center text-gray-400 hover:text-white transition-colors duration-200 disabled:opacity-40"
        :title="$t('visualizer.toggle')"
      >
        <SparklesIcon class="w-5 h-5" />
      </button>

      <button
        v-if="wakeLock.supported.value"
        @click="wakeLock.toggle()"
        :class="[
          'flex-1 flex items-center justify-center transition-colors duration-200',
          wakeLock.active.value ? 'text-spotify-green' : 'text-gray-400 hover:text-white'
        ]"
        :title="wakeLock.enabled.value ? $t('player.keepAwakeOn') : $t('player.keepAwakeOff')"
      >
        <LightBulbIcon class="w-5 h-5" />
      </button>

      <button
        @click="toggleMute"
        :aria-label="isMuted ? $t('player.unmute') : $t('player.mute')"
        class="flex-1 flex items-center justify-center text-gray-400 hover:text-white transition-colors duration-200"
      >
        <SpeakerXMarkIcon v-if="isMuted" class="w-5 h-5" />
        <SpeakerWaveIcon v-else-if="volume > 0.5" class="w-5 h-5" />
        <Bars2Icon v-else class="w-5 h-5" />
      </button>
    </div>
  </div>

  <!-- Desktop Layout. The actions keep the width they need (two rows of buttons below lg); the song info gives way. -->
  <div data-player-bar class="player-bar h-24 shrink-0 bg-light-card dark:bg-spotify-dark border-t border-light-border dark:border-spotify-light hidden sm:grid items-center gap-x-2 lg:gap-x-4 px-4">
    <!-- Current Song Info -->
    <div class="flex items-center min-w-0">
      <div v-if="currentSong" class="flex items-center min-w-0 flex-1">
        <div class="hidden md:block w-14 h-14 bg-light-border dark:bg-spotify-light rounded-md mr-3 overflow-hidden flex-shrink-0">
          <SongCover :song-id="currentSong.id" :alt="currentSong.title" />
        </div>
        <div class="flex-1 min-w-0">
          <p class="text-sm font-medium text-light-text-primary dark:text-white break-words line-clamp-2" :title="currentSong.title">{{ currentSong.title }} (#{{ currentSong.id }})</p>
          <p class="text-xs text-light-text-secondary dark:text-gray-400 break-words line-clamp-2">{{ cast.device ? $t('cast.playingOn', { device: cast.device.name }) : $t('player.currentlyPlaying') }} • {{ formattedTotalPlaytime }} • {{ $t('player.sessionTime') }} {{ formattedSessionPlaytime }}</p>
        </div>
        <button 
          @click="toggleFavorite"
          class="ml-2 p-1 rounded hover:bg-spotify-light transition-colors duration-200"
        >
          <HeartIcon 
            :class="[
              'w-4 h-4',
              currentSong.isFavorite ? 'text-spotify-green fill-current' : 'text-gray-400'
            ]" 
          />
        </button>
        <CastButton class="ml-1" />
      </div>
    </div>
    
    <!-- Player Controls -->
    <div class="flex flex-col items-center min-w-0">
      <!-- Control Buttons -->
      <div class="flex items-center space-x-1 md:space-x-4 mb-2">
        <button 
          @click="toggleShuffle"
          :class="[
            'p-2 rounded-full transition-colors duration-200',
            shuffle ? 'text-spotify-green' : 'text-gray-400 hover:text-white'
          ]"
          :title="$t('player.shuffle')"
        >
          <ArrowsUpDownIcon class="w-4 h-4" />
        </button>
        
        <button 
          @click="previousSong"
          :disabled="!canPlayPrevious"
          class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200 disabled:opacity-50 disabled:cursor-not-allowed"
          :title="$t('player.previous')"
        >
          <BackwardIcon class="w-5 h-5" />
        </button>
        
        <button 
          @click="togglePlay"
          class="w-10 h-10 bg-white rounded-full flex items-center justify-center hover:scale-105 transition-transform duration-200"
          :title="isPlaying ? $t('player.pause') : $t('player.play')"
        >
          <PlayIcon v-if="!isPlaying" class="w-5 h-5 text-black ml-0.5" />
          <PauseIcon v-else class="w-5 h-5 text-black" />
        </button>
        
        <button 
          @click="nextSong"
          :disabled="!canPlayNext"
          class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200 disabled:opacity-50 disabled:cursor-not-allowed"
          :title="$t('player.next')"
        >
          <ForwardIcon class="w-5 h-5" />
        </button>
        
        <button 
          @click="toggleRepeat"
          :class="[
            'p-2 rounded-full transition-colors duration-200 relative',
            repeat !== 'none' ? 'text-spotify-green' : 'text-gray-400 hover:text-white'
          ]"
          :title="$t('player.repeat')"
        >
          <ArrowPathIcon class="w-4 h-4" />
          <span v-if="repeat === 'one'" class="absolute -mt-1 -ml-1 text-xs">1</span>
        </button>
      </div>
      
      <!-- Progress Bar -->
      <div class="flex items-center w-full max-w-md space-x-2">
        <span class="text-xs text-gray-400 w-10 text-right">
          {{ formattedCurrentTime }}
        </span>
        <div class="flex-1">
          <ProgressBar 
            :progress="progress" 
            @seek="handleSeek"
          />
        </div>
        <span class="text-xs text-gray-400 w-10">
          {{ formattedDuration }}
        </span>
      </div>
    </div>
    
    <!-- Volume Controls & Actions -->
    <div class="flex flex-wrap lg:flex-nowrap items-center justify-end 2xl:gap-x-2">
      <!-- Karaoke (instrumental) toggle -->
      <button
        @click="toggleKaraoke"
        :disabled="!karaokeAvailable"
        :class="[
          'p-2 rounded-full transition-colors duration-200',
          karaokeMode && karaokeAvailable ? 'text-spotify-green' : 'text-gray-400 hover:text-white',
          !karaokeAvailable ? 'opacity-40 cursor-not-allowed' : ''
        ]"
        :title="karaokeAvailable ? $t('player.karaoke') : $t('player.karaokeUnavailable')"
      >
        <MicrophoneIcon class="w-5 h-5" />
      </button>

      <!-- Always visible lyrics button -->
      <button
        @click="$emit('toggle-lyrics')"
        class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200"
        :title="$t('player.toggleLyrics')"
      >
        <DocumentTextIcon class="w-5 h-5" />
      </button>
      
      <!-- Add to playlist button -->
      <button 
        @click="openAddToPlaylistModal"
        class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200"
        :title="$t('playlist.addToPlaylist')"
        :disabled="!currentSong"
      >
        <PlusIcon class="w-5 h-5" />
      </button>
      
      <!-- Share song button -->
      <button 
        @click="shareSong"
        class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200"
        title="Share Song"
        :disabled="!currentSong"
      >
        <ShareIcon class="w-5 h-5" />
      </button>
      
      <!-- Sleep Timer (Desktop) -->
      <div class="relative sleep-timer-container">
        <button 
          @click="showSleepTimerMenu = !showSleepTimerMenu"
          :class="[
            'p-2 rounded-full transition-colors duration-200 relative',
            isSleepTimerActive ? 'text-spotify-green' : 'text-gray-400 hover:text-white'
          ]"
          :title="$t('player.sleepTimer')"
        >
          <ClockIcon class="w-5 h-5" />
          <span v-if="isSleepTimerActive" class="absolute -top-1 -right-1 w-2 h-2 bg-spotify-green rounded-full"></span>
        </button>
        
        <!-- Sleep Timer Menu (Desktop) -->
        <div 
          v-if="showSleepTimerMenu"
          class="absolute bottom-full right-0 mb-2 bg-light-card dark:bg-spotify-dark border border-light-border dark:border-spotify-light rounded-lg shadow-lg py-1 min-w-[140px] z-50"
        >
          <button 
            @click="setSleepTimer(0)"
            :class="[
              'w-full px-4 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 0 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimerOff') }}
          </button>
          <button 
            @click="setSleepTimer(30)"
            :class="[
              'w-full px-4 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 30 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimer30') }}
          </button>
          <button 
            @click="setSleepTimer(60)"
            :class="[
              'w-full px-4 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 60 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimer60') }}
          </button>
          <button 
            @click="setSleepTimer(90)"
            :class="[
              'w-full px-4 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 90 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimer90') }}
          </button>
          <button 
            @click="setSleepTimer(120)"
            :class="[
              'w-full px-4 py-2 text-left text-sm hover:bg-light-surface dark:hover:bg-spotify-light transition-colors',
              sleepTimer === 120 ? 'text-spotify-green' : 'text-light-text-primary dark:text-white'
            ]"
          >
            {{ $t('player.sleepTimer120') }}
          </button>
          <div v-if="isSleepTimerActive" class="border-t border-light-border dark:border-spotify-light mt-1 pt-1">
            <div class="px-4 py-2 text-xs text-spotify-green">
              {{ $t('player.sleepTimerActive', { time: formattedSleepTimer }) }}
            </div>
          </div>
        </div>
      </div>
      
      <!-- Song Range Filter (Desktop) -->
      <div class="relative song-range-container">
        <button
          @click="showSongRangeMenu = !showSongRangeMenu"
          :class="[
            'p-2 rounded-full transition-colors duration-200 relative',
            isSongRangeActive ? 'text-spotify-green' : 'text-gray-400 hover:text-white'
          ]"
          :title="$t('player.songRange')"
        >
          <AdjustmentsHorizontalIcon class="w-5 h-5" />
          <span v-if="isSongRangeActive" class="absolute -top-1 -right-1 w-2 h-2 bg-spotify-green rounded-full"></span>
        </button>

        <div
          v-if="showSongRangeMenu"
          class="absolute bottom-full right-0 mb-2 bg-light-card dark:bg-spotify-dark border border-light-border dark:border-spotify-light rounded-lg shadow-lg p-3 min-w-[200px] z-50"
        >
          <h4 class="text-sm font-medium text-light-text-primary dark:text-white mb-2">{{ $t('player.songRange') }}</h4>
          <div class="flex items-center space-x-2 mb-2">
            <input
              v-model.number="rangeFromInput"
              type="number"
              min="1"
              :placeholder="$t('player.songRangeFrom')"
              class="w-20 px-2 py-1 bg-white/10 rounded text-sm border border-white/20 focus:border-spotify-green text-light-text-primary dark:text-white"
            />
            <span class="text-sm text-gray-400">-</span>
            <input
              v-model.number="rangeToInput"
              type="number"
              min="1"
              :placeholder="$t('player.songRangeTo')"
              class="w-20 px-2 py-1 bg-white/10 rounded text-sm border border-white/20 focus:border-spotify-green text-light-text-primary dark:text-white"
            />
          </div>
          <div class="flex items-center space-x-2">
            <button
              @click="saveSongRange"
              class="flex-1 px-3 py-1.5 bg-spotify-green text-black text-sm font-medium rounded hover:bg-spotify-green/80 transition-colors"
            >
              {{ $t('player.songRangeSave') }}
            </button>
            <button
              @click="clearSongRange"
              class="flex-1 px-3 py-1.5 bg-white/10 text-light-text-primary dark:text-white text-sm rounded hover:bg-white/20 transition-colors"
            >
              {{ $t('player.songRangeClear') }}
            </button>
          </div>
          <div v-if="isSongRangeActive" class="mt-2 text-xs text-spotify-green">
            {{ $t('player.songRangeActive', { min: songRangeMin, max: songRangeMax }) }}
          </div>
        </div>
      </div>

      <!-- Visualizer Toggle (Desktop). It draws the sound of this page, which is silent while casting. -->
      <button
        @click="$emit('toggle-visualizer')"
        :disabled="playerStore.casting"
        class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200 disabled:opacity-40"
        :title="$t('visualizer.toggle')"
      >
        <SparklesIcon class="w-5 h-5" />
      </button>

      <!-- Keep screen awake (Desktop) -->
      <button
        v-if="wakeLock.supported.value"
        @click="wakeLock.toggle()"
        :class="[
          'p-2 rounded-full transition-colors duration-200',
          wakeLock.active.value ? 'text-spotify-green' : 'text-gray-400 hover:text-white'
        ]"
        :title="wakeLock.enabled.value ? $t('player.keepAwakeOn') : $t('player.keepAwakeOff')"
      >
        <LightBulbIcon class="w-5 h-5" />
      </button>

      <div class="flex items-center shrink-0">
        <button
          @click="toggleMute"
          class="p-2 rounded-full text-gray-400 hover:text-white transition-colors duration-200"
          :title="isMuted ? $t('player.unmute') : $t('player.mute')"
        >
          <SpeakerXMarkIcon v-if="isMuted" class="w-5 h-5" />
          <SpeakerWaveIcon v-else-if="volume > 0.5" class="w-5 h-5" />
          <Bars2Icon v-else class="w-5 h-5" />
        </button>
      
        <div class="w-24 ml-2">
          <VolumeControl
            :volume="volume"
            :muted="isMuted"
            @volume-change="setVolume"
          />
        </div>
      </div>
    </div>

    <!-- Share modal: note input + native share / copy link. Teleported to body —
         this component's bars are display:none on the other breakpoint, which would
         otherwise hide the modal (it never showed on mobile). -->
    <Teleport to="body">
      <ShareSongModal
        v-if="showShareModal && currentSong"
        :song="currentSong"
        @close="showShareModal = false"
      />
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue'
import { 
  PlayIcon, 
  PauseIcon, 
  ForwardIcon, 
  BackwardIcon,
  ArrowsUpDownIcon,
  ArrowPathIcon,
  SpeakerWaveIcon,
  SpeakerXMarkIcon,
  Bars2Icon,
  HeartIcon,
  DocumentTextIcon,
  PlusIcon,
  ShareIcon,
  ClockIcon,
  SparklesIcon,
  AdjustmentsHorizontalIcon,
  MicrophoneIcon,
  LightBulbIcon
} from '@heroicons/vue/24/outline'
import { useWakeLock } from '@/composables/useWakeLock'
import { usePlayerStore } from '@/stores/player'
import { useCastStore } from '@/stores/cast'
import { useSongsStore } from '@/stores/songs'
import { usePlaylistsStore } from '@/stores/playlists'
import ProgressBar from './ProgressBar.vue'
import VolumeControl from './VolumeControl.vue'
import CastButton from './CastButton.vue'
import SongCover from '@/components/UI/SongCover.vue'
import ShareSongModal from '@/components/UI/ShareSongModal.vue'

// Define emits
const emit = defineEmits<{
  'toggle-lyrics': []
  'add-to-playlist': [song: any]
  'toggle-visualizer': []
}>()

const playerStore = usePlayerStore()
const cast = useCastStore()
const songsStore = useSongsStore()
const playlistsStore = usePlaylistsStore()

// Computed properties
const currentSong = computed(() => playerStore.currentSong)
const isPlaying = computed(() => playerStore.isPlaying)
const volume = computed(() => playerStore.volume)
const isMuted = computed(() => playerStore.isMuted)
const progress = computed(() => playerStore.progress)
const formattedCurrentTime = computed(() => playerStore.formattedCurrentTime)
const formattedDuration = computed(() => playerStore.formattedDuration)
const shuffle = computed(() => playerStore.shuffle)
const repeat = computed(() => playerStore.repeat)
const karaokeMode = computed(() => playerStore.karaokeMode)
const karaokeAvailable = computed(() => playerStore.karaokeAvailable)
const wakeLock = useWakeLock()
// Auto-keep-screen-on: hold the wake lock while audio is actually playing here. A phone that is
// only the remote of a Cast device may sleep.
watch(() => isPlaying.value && !playerStore.casting, (playing) => wakeLock.setAuto(playing), { immediate: true })
const canPlayNext = computed(() => playerStore.canPlayNext)
const canPlayPrevious = computed(() => playerStore.canPlayPrevious)
const sleepTimer = computed(() => playerStore.sleepTimer)
const isSleepTimerActive = computed(() => playerStore.isSleepTimerActive)
const formattedSleepTimer = computed(() => playerStore.formattedSleepTimer)
const formattedTotalPlaytime = computed(() => playerStore.formattedTotalPlaytime)
const formattedSessionPlaytime = computed(() => playerStore.formattedSessionPlaytime)

// Sleep timer menu state
const showSleepTimerMenu = ref(false)
const showShareModal = ref(false)

// Song range state
const showSongRangeMenu = ref(false)
const rangeFromInput = ref<number | undefined>(playerStore.songRangeMin || undefined)
const rangeToInput = ref<number | undefined>(playerStore.songRangeMax || undefined)
const isSongRangeActive = computed(() => playerStore.isSongRangeActive)
const songRangeMin = computed(() => playerStore.songRangeMin)
const songRangeMax = computed(() => playerStore.songRangeMax)

// Methods
function togglePlay() {
  playerStore.togglePlay()
}

async function nextSong() {
  await playerStore.nextSong()
}

async function previousSong() {
  await playerStore.previousSong()
}

function toggleShuffle() {
  playerStore.toggleShuffle()
}

function toggleRepeat() {
  playerStore.toggleRepeat()
}

function toggleKaraoke() {
  playerStore.toggleKaraoke()
}

function toggleMute() {
  playerStore.toggleMute()
}

function setVolume(newVolume: number) {
  playerStore.setVolume(newVolume)
}

function handleSeek(percentage: number) {
  playerStore.seek((percentage / 100) * playerStore.duration)
}

function toggleFavorite() {
  if (currentSong.value) {
    songsStore.toggleFavorite(currentSong.value.id)
  }
}

function setSleepTimer(minutes: number) {
  playerStore.setSleepTimer(minutes)
  showSleepTimerMenu.value = false
}

function saveSongRange() {
  const min = rangeFromInput.value
  const max = rangeToInput.value
  if (min && max && max >= min) {
    playerStore.setSongRange(min, max)
    showSongRangeMenu.value = false
  }
}

function clearSongRange() {
  playerStore.clearSongRange()
  rangeFromInput.value = undefined
  rangeToInput.value = undefined
  showSongRangeMenu.value = false
}

function openAddToPlaylistModal() {
  if (currentSong.value) {
    emit('add-to-playlist', currentSong.value)
  }
}

// Opens the share modal (note input + native share / copy). The modal's own button
// click carries the user activation navigator.share needs — calling prompt() here first
// used to consume it and force the clipboard fallback.
function shareSong() {
  if (!currentSong.value) return
  showShareModal.value = true
}

// Click outside handler to close sleep timer menu  
function handleClickOutside(event: Event) {
  const target = event.target as HTMLElement
  if (!target.closest('.sleep-timer-container')) {
    showSleepTimerMenu.value = false
  }
  if (!target.closest('.song-range-container')) {
    showSongRangeMenu.value = false
  }
}

onMounted(() => {
  document.addEventListener('click', handleClickOutside)
})

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside)
})
</script>

<style scoped>
.player-bar { grid-template-columns: minmax(0, 1fr) 12rem 13.5rem; }
@media (min-width: 768px) { .player-bar { grid-template-columns: minmax(0, 1fr) 15.5rem 13.5rem; } }
@media (min-width: 1024px) {
  .player-bar { grid-template-columns: minmax(0, 1fr) clamp(15.5rem, 62vw - 22rem, 28rem) minmax(max-content, 1fr); }
}
</style>
